package io.github.samuelsramko.plug402.evm

import io.github.samuelsramko.plug402.EvmTypedDataSigner
import io.github.samuelsramko.plug402.PaymentRequirements
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull

private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

class KeccakAndAddressTest {
    @Test
    fun `keccak-256 known answers`() {
        assertEquals("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", hex(Keccak256.hash(ByteArray(0))))
        assertEquals("4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45", hex(Keccak256.hash("abc".toByteArray())))
        assertEquals(
            "4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15",
            hex(Keccak256.hash("The quick brown fox jumps over the lazy dog".toByteArray())),
        )
    }

    @Test
    fun `EIP-55 checksums`() {
        for (a in listOf(
            "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
            "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
            "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB",
            "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb",
            "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
        )) {
            assertEquals(a, EvmAddress.toChecksum(a.lowercase()))
        }
        assertFailsWith<IllegalArgumentException> { EvmAddress.toChecksum("0x123") }
    }
}

class Eip712Test {
    // The example of EIP-712 itself.
    private val mail = Eip712TypedData(
        types = mapOf(
            "EIP712Domain" to listOf(
                Eip712Field("name", "string"), Eip712Field("version", "string"),
                Eip712Field("chainId", "uint256"), Eip712Field("verifyingContract", "address"),
            ),
            "Person" to listOf(Eip712Field("name", "string"), Eip712Field("wallet", "address")),
            "Mail" to listOf(Eip712Field("from", "Person"), Eip712Field("to", "Person"), Eip712Field("contents", "string")),
        ),
        primaryType = "Mail",
        domain = Json.parseToJsonElement(
            """{"name":"Ether Mail","version":"1","chainId":1,"verifyingContract":"0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC"}""",
        ).jsonObject,
        message = Json.parseToJsonElement(
            """{"from":{"name":"Cow","wallet":"0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826"},
               "to":{"name":"Bob","wallet":"0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB"},"contents":"Hello, Bob!"}""",
        ).jsonObject,
    )

    @Test
    fun `EIP-712 reference example`() {
        assertEquals("Mail(Person from,Person to,string contents)Person(string name,address wallet)", mail.encodeType("Mail"))
        assertEquals("c52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e", hex(mail.hashStruct("Mail", mail.message)))
        assertEquals("f2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f", hex(mail.domainSeparator()))
        assertEquals("be609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2", hex(mail.hash()))
    }

    @Test
    fun `JSON form is eth_signTypedData_v4`() {
        val json = Json.parseToJsonElement(mail.toJson()).jsonObject
        assertEquals("Mail", json["primaryType"]!!.jsonPrimitive.content)
        assertEquals(setOf("types", "primaryType", "domain", "message"), json.keys)
        assertEquals(3, json["types"]!!.jsonObject.size)
    }
}

class ExactEvmTest {
    private val payTo = "0x209693bc6afc0c5328ba36faf03c514ef312287c"
    private val asset = "0x036cbd53842c5426634e7929541ec2318f3dcf7e"

    private fun requirement(version: Int = 2, extra: String = """{"name":"USDC","version":"2"}""", network: String = "eip155:84532"): PaymentRequirements {
        val amountKey = if (version == 1) "maxAmountRequired" else "amount"
        return PaymentRequirements(
            Json.parseToJsonElement(
                """{"scheme":"exact","network":"$network","$amountKey":"10000","asset":"$asset","payTo":"$payTo","maxTimeoutSeconds":60,"extra":$extra}""",
            ).jsonObject,
            version,
        )
    }

    private class CapturingSigner : EvmTypedDataSigner {
        var seen: Eip712TypedData? = null
        override val address = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
        override fun signTypedData(typedData: Eip712TypedData): String {
            seen = typedData
            return "0x" + "11".repeat(64) + "00"
        }
    }

    @Test
    fun `v2 authorization matches the official client`() {
        val signer = CapturingSigner()
        val nonce = ByteArray(32) { it.toByte() }
        val payload = ExactEvm.createPayload(signer, requirement(), nowSeconds = 1_740_672_089, nonce = nonce)
        val auth = payload["authorization"] as JsonObject
        assertEquals("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", auth["from"]!!.jsonPrimitive.content)
        assertEquals("0x209693Bc6afc0C5328bA36FaF03C514EF312287C", auth["to"]!!.jsonPrimitive.content)
        assertEquals("10000", auth["value"]!!.jsonPrimitive.content)
        assertEquals("0", auth["validAfter"]!!.jsonPrimitive.content)
        assertEquals("1740672149", auth["validBefore"]!!.jsonPrimitive.content)
        assertEquals("0x" + hex(nonce), auth["nonce"]!!.jsonPrimitive.content)
        // v normalized from 0 to 27
        assertEquals("0x" + "11".repeat(64) + "1b", payload["signature"]!!.jsonPrimitive.content)
        val td = assertNotNull(signer.seen)
        assertEquals("TransferWithAuthorization", td.primaryType)
        assertEquals("0x036CbD53842c5426634e7929541eC2318f3dCF7e", td.domain["verifyingContract"]!!.jsonPrimitive.content)
        assertEquals("84532", td.domain["chainId"]!!.jsonPrimitive.content)
        assertEquals("USDC", td.domain["name"]!!.jsonPrimitive.content)
        assertEquals(auth, td.message)
    }

    @Test
    fun `v1 authorization starts ten minutes in the past`() {
        val payload = ExactEvm.createPayload(CapturingSigner(), requirement(version = 1, network = "base-sepolia"), 1_000_000, ByteArray(32))
        assertEquals("999400", (payload["authorization"] as JsonObject)["validAfter"]!!.jsonPrimitive.content)
    }

    @Test
    fun `unsupported requirements`() {
        assertNull(ExactEvm.unsupportedReason(requirement()))
        assertNull(ExactEvm.unsupportedReason(requirement(extra = """{"name":"USDC","version":"2","assetTransferMethod":"eip3009"}""")))
        assertNotNull(ExactEvm.unsupportedReason(requirement(extra = """{"name":"USDC","version":"2","assetTransferMethod":"permit2"}""")))
        assertNotNull(ExactEvm.unsupportedReason(requirement(extra = """{"name":"USDC"}""")))
        assertNotNull(ExactEvm.unsupportedReason(requirement(network = "eip155:base")))
        assertFailsWith<IllegalArgumentException> { ExactEvm.normalizeSignature("0x1234") }
    }
}
