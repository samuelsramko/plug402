package io.github.samuelsramko.plug402.web3j

import io.github.samuelsramko.plug402.PaymentRequirements
import io.github.samuelsramko.plug402.evm.Eip712Field
import io.github.samuelsramko.plug402.evm.Eip712TypedData
import io.github.samuelsramko.plug402.evm.ExactEvm
import io.github.samuelsramko.plug402.evm.Keccak256
import io.github.samuelsramko.plug402.testkit.TestKeys
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import org.web3j.crypto.Credentials
import org.web3j.crypto.Hash
import org.web3j.crypto.Keys
import org.web3j.crypto.Sign
import org.web3j.crypto.StructuredDataEncoder
import org.web3j.utils.Numeric
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class Web3jEvmSignerTest {
    private val signer = Web3jEvmSigner.fromPrivateKey(TestKeys.EVM_PRIVATE_KEY)

    @Test
    fun `address of Anvil account 0`() {
        assertEquals(TestKeys.EVM_ADDRESS, signer.address)
        assertTrue("ac0974" !in signer.toString())
    }

    @Test
    fun `signs the EIP-712 reference example like the EIP`() {
        // EIP-712's example: private key keccak256("cow")
        val cow = Web3jEvmSigner(Credentials.create(Numeric.toHexString(Hash.sha3("cow".toByteArray()))))
        val mail = Eip712TypedData(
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
        assertEquals(
            "0x4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9d" +
                "07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b91562" + "1c",
            cow.signTypedData(mail),
        )
    }

    @Test
    fun `exact payload signature recovers to the payer`() {
        val r = PaymentRequirements(
            Json.parseToJsonElement(
                """{"scheme":"exact","network":"eip155:84532","amount":"10000","asset":"0x036cbd53842c5426634e7929541ec2318f3dcf7e",
                "payTo":"0x209693bc6afc0c5328ba36faf03c514ef312287c","maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2"}}""",
            ).jsonObject,
            2,
        )
        val payload = ExactEvm.createPayload(signer, r, 1_796_040_000, ByteArray(32) { 3 })
        val auth = payload["authorization"] as JsonObject
        val typed = ExactEvm.authorizationTypedData(84532, "USDC", "2", "0x036cbd53842c5426634e7929541ec2318f3dcf7e", auth)
        val digest = StructuredDataEncoder(typed.toJson()).hashStructuredData()
        assertContentEquals(typed.hash(), digest)
        val sig = Numeric.hexStringToByteArray(payload["signature"]!!.jsonPrimitive.content)
        val key = Sign.signedMessageHashToKey(digest, Sign.SignatureData(sig[64], sig.copyOfRange(0, 32), sig.copyOfRange(32, 64)))
        assertEquals(TestKeys.EVM_ADDRESS, Keys.toChecksumAddress(Keys.getAddress(key)))
    }

    @Test
    fun `plug402 keccak agrees with web3j across block boundaries`() {
        val random = java.util.Random(1)
        for (n in 0..420) {
            val b = ByteArray(n).also { random.nextBytes(it) }
            assertContentEquals(Hash.sha3(b), Keccak256.hash(b), "length $n")
        }
    }
}
