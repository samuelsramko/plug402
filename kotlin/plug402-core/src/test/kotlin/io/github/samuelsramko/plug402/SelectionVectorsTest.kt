package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.evm.Eip712TypedData
import io.github.samuelsramko.plug402.svm.MintInfo
import io.github.samuelsramko.plug402.svm.SolanaPrograms
import io.github.samuelsramko.plug402.svm.SolanaRpc
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * spec/vectors/selection.json (spec 3.2), run through the real [X402Client]: the vector's state is
 * reproduced as ledger receipts, both chains have (fake) signers, and the approval callback
 * approves, rejects or is absent as the case says.
 */
class SelectionVectorsTest {
    private val now = Instant.parse("2026-11-30T12:00:00Z")

    private val evm = object : EvmTypedDataSigner {
        override val address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
        override fun signTypedData(typedData: Eip712TypedData) = "0x" + "11".repeat(64) + "1b"
    }
    private val solana = object : SolanaSigner {
        override val publicKey = "AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9"
        override fun signMessage(message: ByteArray) = ByteArray(64) { 5 }
    }
    private val rpc = object : SolanaRpc {
        override fun getLatestBlockhash(network: String) = "USxhdMQhkMoYC52vEK6giwuQeu2F5SWuXeqS3EeyidB"
        override fun getMintInfo(network: String, mint: String) = MintInfo(SolanaPrograms.TOKEN, 6)
        override fun accountExists(network: String, address: String) = false
    }

    private fun receipt(id: String, ts: Instant, network: String, asset: String, amount: String) = Receipt(
        id = id, ts = Receipt.formatTs(ts), origin = "https://other.example", network = network, asset = asset,
        amount = amount, payTo = "x", scheme = "exact", x402Version = 2, decision = Decision.ALLOW,
        approvedBy = ApprovedBy.POLICY, status = ReceiptStatus.SETTLED,
    )

    /** A ledger whose state is the vector's: spend two hours ago (same UTC day), payments 10 s ago. */
    private fun ledgerFor(state: JsonObject): Ledger {
        val ledger = InMemoryLedger()
        state["spentToday"]!!.jsonArray.forEachIndexed { i, el ->
            val s = el.jsonObject
            ledger.record(
                receipt("spent$i", now.minusSeconds(7200), s["network"]!!.jsonPrimitive.content, s["asset"]!!.jsonPrimitive.content, s["amount"]!!.jsonPrimitive.content),
            )
        }
        repeat(state["paymentsLastMinute"]!!.jsonPrimitive.int) {
            ledger.record(receipt("rate$it", now.minusSeconds(10), "test:none", "none", "0"))
        }
        return ledger
    }

    @TestFactory
    fun `selection vectors`(): List<DynamicTest> {
        val doc = SpecFiles.vector("selection.json")
            ?: return listOf(DynamicTest.dynamicTest("selection.json") { assumeTrue(false, "spec/vectors/selection.json is not generated yet") })
        return doc.jsonObject["cases"]!!.jsonArray.map { el ->
            val case = el.jsonObject
            DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) { run(case) }
        }
    }

    private fun run(case: JsonObject) {
        val version = case["x402Version"]!!.jsonPrimitive.int
        val pr = PaymentRequired.fromJson(
            buildJsonObject {
                put("x402Version", version)
                put("accepts", case["accepts"]!!)
            },
        )
        val calls = mutableListOf<ApprovalRequest>()
        val callback: ApprovalCallback? = when (case["approval"]!!.jsonPrimitive.content) {
            "absent" -> null
            "approve" -> ApprovalCallback { calls += it; true }
            "reject" -> ApprovalCallback { calls += it; false }
            else -> error("unknown approval mode")
        }
        // Optional `signers`: the chain families the client can sign for; absent means both.
        val families = case["signers"]?.takeUnless { it is JsonNull }?.jsonArray?.map { it.jsonPrimitive.content }?.toSet()
            ?: setOf("eip155", "solana")
        require(families.all { it == "eip155" || it == "solana" }) { "unknown signer family in $families" }
        val client = x402Client(SpendPolicy.fromJson(case["policy"]!!)) {
            evmSigner(if ("eip155" in families) evm else null)
            solanaSigner(if ("solana" in families) solana else null)
            solanaRpc(rpc)
            ledger(ledgerFor(case["state"]!!.jsonObject))
            approval(callback)
            clock(Clock.fixed(now, ZoneOffset.UTC))
        }
        val expected = case["expected"]!!.jsonObject
        val expectedEntries = expected["entries"]!!.jsonArray.map {
            val e = it.jsonObject
            Triple(e["index"]!!.jsonPrimitive.int, e["decision"]!!.jsonPrimitive.content, e["reason"]!!.jsonPrimitive.content)
        }
        fun List<EntryDecision>.triples() = map { Triple(it.index, it.decision.code, it.reason.code) }
        val url = case["origin"]!!.jsonPrimitive.content + "/premium?q=1"
        assertEquals(expectedEntries, client.decide(url, pr).triples(), "entries")
        when (expected["outcome"]!!.jsonPrimitive.content) {
            "pay" -> {
                val paid = expected["paid"]!!.jsonObject
                val prepared = client.preparePayment(url, pr)
                assertEquals(paid["index"]!!.jsonPrimitive.int, prepared.index, "paid index")
                assertEquals(paid["decision"]!!.jsonPrimitive.content, prepared.receipt.decision.code, "paid decision")
                assertEquals(paid["approvedBy"]!!.jsonPrimitive.content, prepared.receipt.approvedBy.name.lowercase(), "approvedBy")
                assertEquals(paid["policyHash"]!!.jsonPrimitive.content, prepared.receipt.policyHash, "policyHash")
                assertEquals(paid["policyHash"]!!.jsonPrimitive.content, client.policyHash, "client policyHash")
                assertEquals(paid["rule"]!!.jsonPrimitive.content, prepared.receipt.rule, "rule")
                assertEquals(ReceiptStatus.PENDING, client.ledger.receipts().last().status)
            }
            "deny" -> {
                val receiptsBefore = client.ledger.receipts().size
                val denied = assertFailsWith<PaymentDenied> { client.preparePayment(url, pr) }
                assertEquals(expectedEntries, denied.entries.triples(), "PaymentDenied entries")
                assertEquals(receiptsBefore, client.ledger.receipts().size, "no receipt on denial")
            }
            else -> error("unknown outcome")
        }

        val request = expected["approvalRequest"]!!
        if (request is JsonNull) {
            assertTrue(calls.isEmpty(), "the approval callback must not be called")
        } else {
            val r = request.jsonObject
            val call = calls.single()
            assertEquals(r["scheme"]!!.jsonPrimitive.content, call.scheme)
            assertEquals(r["network"]!!.jsonPrimitive.content, call.network)
            assertEquals(r["asset"]!!.jsonPrimitive.content, call.asset)
            assertEquals(r["amount"]!!.jsonPrimitive.content, call.amount)
            assertEquals(r["payTo"]!!.jsonPrimitive.content, call.payTo)
            assertEquals(r["origin"]!!.jsonPrimitive.content, call.origin)
        }
    }
}
