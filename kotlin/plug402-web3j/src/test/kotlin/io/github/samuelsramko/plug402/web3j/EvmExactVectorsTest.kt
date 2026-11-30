package io.github.samuelsramko.plug402.web3j

import io.github.samuelsramko.plug402.PaymentPayloads
import io.github.samuelsramko.plug402.PaymentRequired
import io.github.samuelsramko.plug402.X402Http
import io.github.samuelsramko.plug402.evm.Eip712TypedData
import io.github.samuelsramko.plug402.evm.ExactEvm
import io.github.samuelsramko.plug402.testkit.SpecVectors
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import org.web3j.utils.Numeric
import kotlin.test.assertEquals

/**
 * spec/vectors/evm-exact.json, generated from the official TypeScript SDK (@x402/evm + viem):
 * the interoperability check of the hand-written Kotlin implementation.
 */
class EvmExactVectorsTest {
    @TestFactory
    fun `evm exact vectors`(): List<DynamicTest> {
        val doc = SpecVectors.load("evm-exact.json")
            ?: return listOf(DynamicTest.dynamicTest("evm-exact.json") { assumeTrue(false, "spec/vectors/evm-exact.json is not generated yet") })
        return doc["cases"]!!.jsonArray.map { el ->
            val case = el.jsonObject
            DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) { run(case) }
        }
    }

    private fun run(case: JsonObject) {
        val inputs = case["inputs"]!!.jsonObject
        val expected = case["expected"]!!.jsonObject
        fun exp(k: String) = expected[k]!!.jsonPrimitive.content

        val signer = Web3jEvmSigner.fromPrivateKey(inputs["privateKey"]!!.jsonPrimitive.content)
        assertEquals(exp("payer"), signer.address, "payer")

        val pr = PaymentRequired.fromJson(inputs["paymentRequired"]!!)
        assertEquals(case["x402Version"]!!.jsonPrimitive.int, pr.x402Version)
        val requirement = pr.requirements.single()
        assertEquals(inputs["chainId"]!!.jsonPrimitive.long, ExactEvm.chainId(requirement.network!!))

        // Capture the typed data the client hands to the signer.
        var typed: Eip712TypedData? = null
        val capturing = object : io.github.samuelsramko.plug402.EvmTypedDataSigner {
            override val address = signer.address
            override fun signTypedData(typedData: Eip712TypedData): String = signer.signTypedData(typedData).also { typed = typedData }
        }
        val payload = ExactEvm.createPayload(
            capturing, requirement, inputs["now"]!!.jsonPrimitive.long,
            Numeric.hexStringToByteArray(inputs["nonce"]!!.jsonPrimitive.content),
        )
        val td = typed!!
        assertEquals(expected["domain"], td.domain, "domain")
        assertEquals(exp("primaryType"), td.primaryType, "primaryType")
        val expectedTypes = expected["types"]!!.jsonObject
        for ((name, fields) in expectedTypes) {
            assertEquals(fields, td.toJsonElement()["types"]!!.jsonObject[name], "types.$name")
        }
        assertEquals(expected["message"], td.message, "message")
        val auth = payload["authorization"]!!.jsonObject
        assertEquals(exp("validAfter"), auth["validAfter"]!!.jsonPrimitive.content, "validAfter")
        assertEquals(exp("validBefore"), auth["validBefore"]!!.jsonPrimitive.content, "validBefore")
        assertEquals(exp("digest"), Numeric.toHexString(td.hash()), "digest")
        assertEquals(exp("signature"), payload["signature"]!!.jsonPrimitive.content, "signature")

        val envelope = PaymentPayloads.build(pr, requirement, payload)
        assertEquals(expected["paymentPayload"], envelope, "paymentPayload")
        assertEquals(exp("headerName"), PaymentPayloads.headerName(pr.x402Version), "headerName")
        assertEquals(expected["paymentPayload"], X402Http.decodeHeader(exp("header")), "the vector's header decodes to its paymentPayload")
        // Same key order as the official client, so the header is byte-identical too.
        assertEquals(exp("header"), X402Http.encodeHeader(envelope), "header bytes")
    }
}
