package io.github.samuelsramko.plug402.testkit

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.sol4k.Base58
import org.web3j.crypto.Keys
import org.web3j.crypto.Sign
import org.web3j.crypto.StructuredDataEncoder
import org.web3j.utils.Numeric
import java.math.BigInteger
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * An in-process x402 resource server (spec/README.md section 5), independent of any HTTP stack:
 * transports adapt [handle] to MockWebServer, Ktor MockEngine and so on.
 *
 * Unpaid requests get a 402 (v2: `PAYMENT-REQUIRED` header; v1: JSON body). A paid request is
 * checked: the envelope, that `accepted` is one of the offered entries, and the scheme payload —
 * for EVM that the EIP-712 signature recovers to `authorization.from` (web3j's encoder and
 * ecrecover), for Solana that the fee payer slot is empty and the payer's ed25519 signature
 * verifies (JDK Ed25519) over a transfer of the right amount to the right token account.
 */
class MockX402Server(
    val x402Version: Int,
    val accepts: List<JsonObject>,
    val resourceUrl: String = "https://api.example.com/premium",
) {
    enum class Mode {
        /** 200 with a successful settlement response. */
        SETTLE,

        /** 402 again, with a failed settlement response. */
        REJECT_PAID,

        /** 200 without any settlement header. */
        NO_SETTLEMENT_HEADER,

        /** 500. */
        SERVER_ERROR,
    }

    data class Response(val status: Int, val headers: Map<String, String>, val body: String)

    data class VerifiedPayment(val acceptedIndex: Int, val payer: String, val network: String, val amount: BigInteger)

    @Volatile
    var mode: Mode = Mode.SETTLE
    val unpaidRequests = AtomicInteger()
    val paidRequests = AtomicInteger()
    val verified = CopyOnWriteArrayList<VerifiedPayment>()
    val rejected = CopyOnWriteArrayList<String>()

    private val paymentHeader = if (x402Version == 2) "PAYMENT-SIGNATURE" else "X-PAYMENT"
    private val responseHeader = if (x402Version == 2) "PAYMENT-RESPONSE" else "X-PAYMENT-RESPONSE"

    /** Handles one request; [header] reads a request header (case-insensitive). */
    fun handle(header: (String) -> String?): Response {
        val payment = header(paymentHeader) ?: return paymentRequired("payment required").also { unpaidRequests.incrementAndGet() }
        paidRequests.incrementAndGet()
        val verifiedPayment = try {
            verify(payment)
        } catch (e: Exception) {
            rejected += e.message ?: e.toString()
            return Response(400, mapOf("Content-Type" to "application/json"), """{"error":"invalid payment: ${e.message}"}""")
        }
        verified += verifiedPayment
        val network = accepts[verifiedPayment.acceptedIndex]["network"]!!.jsonPrimitive.content
        return when (mode) {
            Mode.SETTLE -> Response(
                200,
                mapOf("Content-Type" to "application/json", responseHeader to settle(true, network, verifiedPayment.payer)),
                """{"data":"premium"}""",
            )
            Mode.REJECT_PAID -> {
                val required = paymentRequired("insufficient_funds")
                required.copy(headers = required.headers + (responseHeader to settle(false, network, verifiedPayment.payer)))
            }
            Mode.NO_SETTLEMENT_HEADER -> Response(200, mapOf("Content-Type" to "application/json"), """{"data":"premium"}""")
            Mode.SERVER_ERROR -> Response(500, mapOf("Content-Type" to "text/plain"), "boom")
        }
    }

    private fun paymentRequired(error: String): Response {
        val json = buildJsonObject {
            put("x402Version", x402Version)
            put("error", error)
            if (x402Version == 2) putJsonObject("resource") { put("url", resourceUrl) }
            putJsonArray("accepts") { accepts.forEach { add(it) } }
        }
        return if (x402Version == 2) {
            Response(402, mapOf("Content-Type" to "application/json", "PAYMENT-REQUIRED" to b64(json)), "{}")
        } else {
            Response(402, mapOf("Content-Type" to "application/json"), json.toString())
        }
    }

    private fun settle(success: Boolean, network: String, payer: String): String = b64(
        buildJsonObject {
            put("success", success)
            if (!success) put("errorReason", "insufficient_funds")
            put("transaction", if (!success) "" else if (network.startsWith("eip155") || network.startsWith("base")) "0x" + "ab".repeat(32) else Base58.encode(ByteArray(64) { 7 }))
            put("network", network)
            put("payer", payer)
        },
    )

    private fun verify(header: String): VerifiedPayment {
        val payload = Json.parseToJsonElement(String(Base64.getDecoder().decode(header), Charsets.UTF_8)).jsonObject
        require(payload["x402Version"]!!.jsonPrimitive.int == x402Version) { "wrong x402Version" }
        val index: Int
        if (x402Version == 2) {
            val accepted = payload["accepted"] ?: error("missing accepted")
            index = accepts.indexOf(accepted)
            require(index >= 0) { "accepted is not one of the offered requirements" }
            require(payload["resource"]?.jsonObject?.get("url")?.jsonPrimitive?.content == resourceUrl) { "resource not echoed" }
            require(payload.keys.all { it in setOf("x402Version", "resource", "accepted", "payload", "extensions") }) { "unexpected keys" }
        } else {
            require(payload.keys == setOf("x402Version", "scheme", "network", "payload")) { "v1 envelope keys ${payload.keys}" }
            index = accepts.indexOfFirst {
                it["scheme"] == payload["scheme"] && it["network"] == payload["network"]
            }
            require(index >= 0) { "scheme/network not offered" }
        }
        val req = accepts[index]
        val network = req["network"]!!.jsonPrimitive.content
        val amount = BigInteger(req[if (x402Version == 2) "amount" else "maxAmountRequired"]!!.jsonPrimitive.content)
        val schemePayload = payload["payload"]!!.jsonObject
        val payer = if (network.startsWith("eip155:") || network.startsWith("base")) {
            verifyEvm(req, schemePayload, amount)
        } else {
            verifySvm(req, schemePayload, amount)
        }
        return VerifiedPayment(index, payer, network, amount)
    }

    private fun verifyEvm(req: JsonObject, payload: JsonObject, amount: BigInteger): String {
        val auth = payload["authorization"]!!.jsonObject
        fun a(k: String) = auth[k]!!.jsonPrimitive.content
        require(a("to").equals(req["payTo"]!!.jsonPrimitive.content, ignoreCase = true)) { "authorization.to is not payTo" }
        require(BigInteger(a("value")) == amount) { "authorization.value is not the amount" }
        val now = System.currentTimeMillis() / 1000
        require(BigInteger(a("validBefore")) > BigInteger.valueOf(now)) { "authorization expired" }
        require(BigInteger(a("validAfter")) <= BigInteger.valueOf(now)) { "authorization not yet valid" }
        require(Numeric.hexStringToByteArray(a("nonce")).size == 32) { "nonce is not 32 bytes" }
        val network = req["network"]!!.jsonPrimitive.content
        val chainId = when (network) {
            "base" -> 8453L
            "base-sepolia" -> 84532L
            else -> network.removePrefix("eip155:").toLong()
        }
        val extra = req["extra"]!!.jsonObject
        // The typed data is written out here by hand, independent of plug402's encoder.
        val typedData = """
            {"types":{
              "EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],
              "TransferWithAuthorization":[{"name":"from","type":"address"},{"name":"to","type":"address"},{"name":"value","type":"uint256"},{"name":"validAfter","type":"uint256"},{"name":"validBefore","type":"uint256"},{"name":"nonce","type":"bytes32"}]},
             "primaryType":"TransferWithAuthorization",
             "domain":{"name":${extra["name"]},"version":${extra["version"]},"chainId":$chainId,"verifyingContract":${req["asset"]}},
             "message":$auth}
        """.trimIndent()
        val digest = StructuredDataEncoder(typedData).hashStructuredData()
        val sig = Numeric.hexStringToByteArray(payload["signature"]!!.jsonPrimitive.content)
        require(sig.size == 65) { "signature is not 65 bytes" }
        val key = Sign.signedMessageHashToKey(digest, Sign.SignatureData(sig[64], sig.copyOfRange(0, 32), sig.copyOfRange(32, 64)))
        val recovered = "0x" + Keys.getAddress(key)
        require(recovered.equals(a("from"), ignoreCase = true)) { "signature recovers to $recovered, not authorization.from" }
        return Keys.toChecksumAddress(recovered)
    }

    private fun verifySvm(req: JsonObject, payload: JsonObject, amount: BigInteger): String {
        val wire = Base64.getDecoder().decode(payload["transaction"]!!.jsonPrimitive.content)
        require(wire.size <= 1232) { "transaction too large" }
        val tx = SolanaWire.parse(wire)
        val extra = req["extra"]!!.jsonObject
        val feePayer = extra["feePayer"]!!.jsonPrimitive.content
        require(tx.version == 0) { "not a version-0 transaction" }
        require(tx.lookups == 0) { "address lookup tables are not expected" }
        require(tx.numSigners == 2 && tx.signatures.size == 2) { "expected exactly two signers" }
        require(tx.accounts[0] == feePayer) { "fee payer is not account 0" }
        require(tx.signatures[0].all { it.toInt() == 0 }) { "the fee payer slot must be empty" }
        val payer = tx.accounts[1]
        require(SolanaWire.verifyEd25519(payer, tx.message, tx.signatures[1])) { "payer signature does not verify" }
        // fee payer isolation: it appears in no instruction
        require(tx.instructions.none { feePayer in it.accounts || it.program == feePayer }) { "fee payer used in an instruction" }
        val transfers = tx.instructions.filter {
            it.program in setOf("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") &&
                it.data.isNotEmpty() && it.data[0].toInt() == 12
        }
        require(transfers.size == 1) { "expected one TransferChecked" }
        val t = transfers.single()
        val mint = req["asset"]!!.jsonPrimitive.content
        require(t.accounts[1] == mint) { "wrong mint" }
        require(t.accounts[2] == SolanaWire.ata(req["payTo"]!!.jsonPrimitive.content, mint, t.program)) { "wrong destination token account" }
        require(t.accounts[0] == SolanaWire.ata(payer, mint, t.program)) { "wrong source token account" }
        require(t.accounts[3] == payer) { "authority is not the payer" }
        require(SolanaWire.u64le(t.data, 1) == amount) { "wrong amount" }
        val memo = tx.instructions.filter { it.program == "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" }
        require(memo.size == 1) { "expected one memo" }
        (extra["memo"] as? JsonPrimitive)?.let { require(String(memo.single().data) == it.content) { "memo does not match extra.memo" } }
        return payer
    }

    private fun b64(json: JsonElement): String = Base64.getEncoder().encodeToString(json.toString().toByteArray(Charsets.UTF_8))

    companion object {
        fun evmAccept(amount: String = "10000", payTo: String = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", v1: Boolean = false): JsonObject =
            Json.parseToJsonElement(
                if (v1) {
                    """{"scheme":"exact","network":"base-sepolia","maxAmountRequired":"$amount","resource":"https://api.example.com/premium",
                    "description":"","mimeType":"application/json","payTo":"$payTo","maxTimeoutSeconds":60,
                    "asset":"${TestKeys.BASE_SEPOLIA_USDC}","extra":{"name":"USDC","version":"2"}}"""
                } else {
                    """{"scheme":"exact","network":"eip155:84532","amount":"$amount","asset":"${TestKeys.BASE_SEPOLIA_USDC}",
                    "payTo":"$payTo","maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2"}}"""
                },
            ).jsonObject

        fun svmAccept(amount: String = "10000", v1: Boolean = false, memo: String? = null): JsonObject {
            val memoPart = memo?.let { ""","memo":"$it"""" } ?: ""
            return Json.parseToJsonElement(
                if (v1) {
                    """{"scheme":"exact","network":"solana-devnet","maxAmountRequired":"$amount","resource":"https://api.example.com/premium",
                    "description":"","mimeType":"application/json","payTo":"${TestKeys.SOLANA_PAY_TO}","maxTimeoutSeconds":60,
                    "asset":"${TestKeys.DEVNET_USDC}","extra":{"feePayer":"${TestKeys.SOLANA_FEE_PAYER}"$memoPart}}"""
                } else {
                    """{"scheme":"exact","network":"solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1","amount":"$amount","asset":"${TestKeys.DEVNET_USDC}",
                    "payTo":"${TestKeys.SOLANA_PAY_TO}","maxTimeoutSeconds":60,
                    "extra":{"feePayer":"${TestKeys.SOLANA_FEE_PAYER}","recentBlockhash":"${TestKeys.BLOCKHASH}"$memoPart}}"""
                },
            ).jsonObject
        }
    }
}
