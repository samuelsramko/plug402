package io.github.samuelsramko.plug402.sol4k

import io.github.samuelsramko.plug402.PaymentPayloads
import io.github.samuelsramko.plug402.PaymentRequired
import io.github.samuelsramko.plug402.X402Http
import io.github.samuelsramko.plug402.svm.ExactSvm
import io.github.samuelsramko.plug402.svm.MintInfo
import io.github.samuelsramko.plug402.svm.ProgramAddress
import io.github.samuelsramko.plug402.svm.SolanaTransactions
import io.github.samuelsramko.plug402.testkit.SolanaWire
import io.github.samuelsramko.plug402.testkit.SpecVectors
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import org.sol4k.Base58
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * spec/vectors/svm-exact.json, generated from the official TypeScript SDK (@x402/svm +
 * @solana/kit): the message bytes, the payer's signature and the wire transaction must match.
 */
class SvmExactVectorsTest {
    @TestFactory
    fun `svm exact vectors`(): List<DynamicTest> {
        val doc = SpecVectors.load("svm-exact.json")
            ?: return listOf(DynamicTest.dynamicTest("svm-exact.json") { assumeTrue(false, "spec/vectors/svm-exact.json is not generated yet") })
        return doc["cases"]!!.jsonArray.map { el ->
            val case = el.jsonObject
            DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) { run(case) }
        }
    }

    private fun hex(s: String): ByteArray = s.removePrefix("0x").chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private fun run(case: JsonObject) {
        val inputs = case["inputs"]!!.jsonObject
        val expected = case["expected"]!!.jsonObject
        fun exp(k: String) = expected[k]!!.jsonPrimitive.content

        val signer = Sol4kSolanaSigner.fromSecretKey(hex(inputs["payerSeed"]!!.jsonPrimitive.content))
        assertEquals(exp("payer"), signer.publicKey, "payer")

        val pr = PaymentRequired.fromJson(inputs["paymentRequired"]!!)
        assertEquals(case["x402Version"]!!.jsonPrimitive.int, pr.x402Version)
        val r = pr.requirements.single()
        val rpc = inputs["rpc"]!!.jsonObject
        val account = rpc["getAccountInfo"]!!.jsonObject
        val mintInfo = MintInfo(account["owner"]!!.jsonPrimitive.content, account["decimals"]!!.jsonPrimitive.int)
        val blockhash = ExactSvm.blockhashHint(r)
            ?: rpc["getLatestBlockhash"]!!.jsonObject["blockhash"]!!.jsonPrimitive.content
        val nonce = inputs["memoNonce"]!!.let { if (it is JsonNull) ByteArray(16) else hex(it.jsonPrimitive.content) }
        val memo = ExactSvm.memo(r, nonce)

        assertEquals(exp("feePayer"), ExactSvm.feePayer(r), "feePayer")
        assertEquals(exp("tokenProgram"), mintInfo.tokenProgram)
        assertEquals(exp("sourceAta"), ProgramAddress.associatedTokenAddress(signer.publicKey, r.asset!!, mintInfo.tokenProgram), "sourceAta")
        assertEquals(exp("destinationAta"), ProgramAddress.associatedTokenAddress(r.payTo!!, r.asset!!, mintInfo.tokenProgram), "destinationAta")
        assertEquals(exp("memo"), String(memo, Charsets.UTF_8), "memo")
        assertEquals(exp("recentBlockhash"), blockhash, "recentBlockhash")
        assertEquals(expected["transactionVersion"]!!.jsonPrimitive.int, ExactSvm.transactionVersion(r.extra), "transactionVersion")

        val message = ExactSvm.buildMessage(r, signer.publicKey, mintInfo, blockhash, memo)
        val em = expected["message"]!!.jsonObject
        val header = em["header"]!!.jsonObject
        assertEquals(header["numSignerAccounts"]!!.jsonPrimitive.int, message.numRequiredSignatures)
        assertEquals(header["numReadonlySignerAccounts"]!!.jsonPrimitive.int, message.numReadonlySignedAccounts)
        assertEquals(header["numReadonlyNonSignerAccounts"]!!.jsonPrimitive.int, message.numReadonlyUnsignedAccounts)
        assertEquals(em["staticAccounts"]!!.jsonArray.map { it.jsonPrimitive.content }, message.staticAccounts, "staticAccounts")

        // The instructions, read back from our bytes with an independent parser.
        val parsed = SolanaWire.parse(SolanaTransactions.wire(message, emptyMap()))
        val expectedIxs = em["instructions"]!!.jsonArray.map { it.jsonObject }
        assertEquals(expectedIxs.size, parsed.instructions.size, "instruction count")
        expectedIxs.zip(parsed.instructions).forEachIndexed { i, (e, got) ->
            assertEquals(e["programAddress"]!!.jsonPrimitive.content, got.program, "instruction $i program")
            assertEquals(e["accounts"]!!.jsonArray.map { it.jsonPrimitive.content }, got.accounts, "instruction $i accounts")
            assertEquals(e["data"]!!.jsonPrimitive.content, "0x" + got.data.joinToString("") { "%02x".format(it) }, "instruction $i data")
        }
        assertEquals(expected["computeUnitLimit"]!!.jsonPrimitive.long, SolanaWire.u64le(parsed.instructions[0].data.copyOf(9), 1).toLong(), "computeUnitLimit")

        assertEquals(exp("messageBase64"), Base64.getEncoder().encodeToString(message.bytes), "message bytes")
        val signature = signer.signMessage(message.bytes)
        assertEquals(exp("payerSignatureBase64"), Base64.getEncoder().encodeToString(signature), "payer signature")
        assertEquals(exp("payerSignature"), Base58.encode(signature), "payer signature (base58)")
        assertTrue(SolanaWire.verifyEd25519(signer.publicKey, message.bytes, signature))

        // The whole payload, through the scheme entry point, and its envelope and header.
        val payload = ExactSvm.createPayload(signer, r, mintInfo, blockhash, memo)
        assertEquals(exp("transaction"), payload["transaction"]!!.jsonPrimitive.content, "wire transaction")
        val wire = Base64.getDecoder().decode(exp("transaction"))
        assertContentEquals(ByteArray(64), wire.copyOfRange(1, 65), "fee payer slot is empty")

        val envelope = PaymentPayloads.build(pr, r, payload)
        assertEquals(expected["paymentPayload"], envelope, "paymentPayload")
        assertEquals(exp("headerName"), PaymentPayloads.headerName(pr.x402Version), "headerName")
        assertEquals(expected["paymentPayload"], X402Http.decodeHeader(exp("header")), "the vector's header decodes to its paymentPayload")
        assertEquals(exp("header"), X402Http.encodeHeader(envelope), "header bytes")
    }
}
