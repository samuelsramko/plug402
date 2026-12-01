package io.github.samuelsramko.plug402.okhttp

import io.github.samuelsramko.plug402.Networks
import io.github.samuelsramko.plug402.PaymentDenied
import io.github.samuelsramko.plug402.Reason
import io.github.samuelsramko.plug402.ReceiptStatus
import io.github.samuelsramko.plug402.SpendPolicy
import io.github.samuelsramko.plug402.X402Client
import io.github.samuelsramko.plug402.X402Http
import io.github.samuelsramko.plug402.sol4k.Sol4kSolanaRpc
import io.github.samuelsramko.plug402.sol4k.Sol4kSolanaSigner
import io.github.samuelsramko.plug402.svm.Base58
import io.github.samuelsramko.plug402.web3j.Web3jEvmSigner
import io.github.samuelsramko.plug402.x402Client
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.sol4k.Connection
import org.sol4k.RpcUrl
import java.io.File
import java.util.Collections
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Pays real testnet endpoints. Runs only with `PLUG402_E2E=1`; keys and URLs come from the
 * environment or a git-ignored `.env` (repo root, then `kotlin/`), with the same names as the
 * other languages (spec 5); empty values count as unset:
 *
 * ```
 * PLUG402_E2E_EVM_PRIVATE_KEY=   # funded with Base Sepolia USDC; testnet only
 * PLUG402_E2E_EVM_URL=           # an x402 endpoint that charges on eip155:84532
 * PLUG402_E2E_SOLANA_SECRET_KEY= # 64-byte secret key, base58 or a JSON byte array; devnet only
 * PLUG402_E2E_SVM_URL=           # an x402 endpoint that charges on Solana devnet
 * PLUG402_E2E_SOLANA_RPC_URL=    # optional, defaults to the public devnet RPC
 * ```
 *
 * A local resource server for the two URLs is in `e2e/server`. The policy allows Base Sepolia and
 * Solana devnet USDC only, at most 0.10 per request, so a mainnet requirement is refused by default
 * deny. Keys are never printed; the public transaction id is (in the test report's stdout).
 *
 * `PLUG402_E2E=1 ./gradlew :plug402-okhttp:test --tests '*TestnetE2eTest' --rerun`
 */
@EnabledIfEnvironmentVariable(named = "PLUG402_E2E", matches = "1")
class TestnetE2eTest {
    private val env: Map<String, String> by lazy {
        val repo = File(System.getProperty("plug402.specDir") ?: "../../spec").canonicalFile.parentFile
        val fromFiles = listOf(File(repo, ".env"), File(repo, "kotlin/.env")).filter { it.isFile }.flatMap { f ->
            f.readLines().mapNotNull { line ->
                val t = line.trim()
                if (t.isEmpty() || t.startsWith("#") || '=' !in t) return@mapNotNull null
                val k = t.substringBefore('=').trim().removePrefix("export ").trim()
                val v = t.substringAfter('=').trim().removeSurrounding("\"").removeSurrounding("'")
                if (v.isEmpty()) null else k to v
            }
        }.toMap()
        fromFiles + System.getenv().filterKeys { it.startsWith("PLUG402_E2E_") }.filterValues { it.isNotEmpty() }
    }

    private fun policy(maxPerRequest: String = "100000") = SpendPolicy.fromJson(
        """{"version":1,"networks":["$BASE_SEPOLIA","${Networks.SOLANA_DEVNET}"],"limits":[
          {"network":"$BASE_SEPOLIA","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","maxPerRequest":"$maxPerRequest","maxPerDay":"1000000"},
          {"network":"${Networks.SOLANA_DEVNET}","asset":"4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU","maxPerRequest":"$maxPerRequest","maxPerDay":"1000000"}],
          "maxPaymentsPerMinute":5}""",
    )

    @Test
    fun `pays a Base Sepolia endpoint`() {
        val key = env["PLUG402_E2E_EVM_PRIVATE_KEY"]
        val url = env["PLUG402_E2E_EVM_URL"]
        assumeTrue(key != null && url != null, "PLUG402_E2E_EVM_PRIVATE_KEY and PLUG402_E2E_EVM_URL are not set")
        val client = x402Client(policy()) { evmSigner(Web3jEvmSigner.fromPrivateKey(key!!)) }
        pay(client, url!!, BASE_SEPOLIA)
    }

    @Test
    fun `pays a Solana devnet endpoint`() {
        val secret = env["PLUG402_E2E_SOLANA_SECRET_KEY"]
        val url = env["PLUG402_E2E_SVM_URL"]
        assumeTrue(secret != null && url != null, "PLUG402_E2E_SOLANA_SECRET_KEY and PLUG402_E2E_SVM_URL are not set")
        val bytes = secret!!.trim().let { s ->
            if (s.startsWith("[")) s.removeSurrounding("[", "]").split(',').map { it.trim().toInt().toByte() }.toByteArray() else Base58.decode(s)
        }
        val rpcUrl = env["PLUG402_E2E_SOLANA_RPC_URL"]
        val connection = if (rpcUrl != null) Connection(rpcUrl) else Connection(RpcUrl.DEVNET)
        val client = x402Client(policy()) {
            solanaSigner(Sol4kSolanaSigner.fromSecretKey(bytes))
            solanaRpc(Sol4kSolanaRpc(Networks.SOLANA_DEVNET, connection))
        }
        pay(client, url!!, Networks.SOLANA_DEVNET)
    }

    @Test
    fun `a price above maxPerRequest is denied before anything is signed`() {
        val key = env["PLUG402_E2E_EVM_PRIVATE_KEY"]
        val url = env["PLUG402_E2E_EVM_URL"]
        assumeTrue(key != null && url != null, "PLUG402_E2E_EVM_PRIVATE_KEY and PLUG402_E2E_EVM_URL are not set")
        // The e2e server charges 1000 atomic units; allow at most 999.
        val client = x402Client(policy("999")) { evmSigner(Web3jEvmSigner.fromPrivateKey(key!!)) }
        val sent = Collections.synchronizedList(mutableListOf<Boolean>())
        val denied = assertFailsWith<PaymentDenied> {
            http(client, sent).newCall(Request.Builder().url(url!!).build()).execute().close()
        }
        assertEquals(listOf(Reason.OVER_PER_REQUEST), denied.entries.map { it.reason })
        assertEquals(listOf(false), sent.toList(), "one unpaid request, no payment sent")
        assertTrue(client.ledger.receipts().isEmpty(), "no receipt")
        println("e2e: denied over-per-request, nothing signed")
    }

    /** OkHttp with the x402 interceptor, then a recorder of whether each request carried a payment (names only). */
    private fun http(client: X402Client, sent: MutableList<Boolean>): OkHttpClient = OkHttpClient.Builder()
        .x402(client)
        .addInterceptor(
            Interceptor { chain ->
                val headers = chain.request().headers
                sent += PAYMENT_HEADERS.any { headers[it] != null }
                chain.proceed(chain.request())
            },
        )
        .build()

    private fun pay(client: X402Client, url: String, network: String) {
        val sent = Collections.synchronizedList(mutableListOf<Boolean>())
        val settle = http(client, sent).newCall(Request.Builder().url(url).build()).execute().use { r ->
            assertTrue(r.isSuccessful, "status ${r.code}")
            assertNotNull(X402Http.parseSettleResponse { r.header(it) }, "PAYMENT-RESPONSE header")
        }
        assertEquals(listOf(false, true), sent.toList(), "one unpaid request, then one paid retry")
        assertTrue(settle.success, "settlement failed: ${settle.errorReason}")
        assertEquals(network, settle.network)
        val receipt = client.ledger.receipts().single()
        assertEquals(network, receipt.network, "testnet only")
        assertEquals(ReceiptStatus.SETTLED, receipt.status)
        assertNotNull(receipt.transaction, "settlement transaction id")
        assertEquals(settle.transaction, receipt.transaction, "receipt transaction = PAYMENT-RESPONSE transaction")
        println("e2e: settled ${receipt.amount} on ${receipt.network}, transaction ${receipt.transaction}")
    }

    private companion object {
        const val BASE_SEPOLIA = "eip155:84532"
        val PAYMENT_HEADERS = listOf("PAYMENT-SIGNATURE", "X-PAYMENT")
    }
}
