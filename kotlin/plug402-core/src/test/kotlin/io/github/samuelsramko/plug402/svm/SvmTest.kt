package io.github.samuelsramko.plug402.svm

import io.github.samuelsramko.plug402.PaymentRequirements
import io.github.samuelsramko.plug402.SolanaSigner
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class Base58Test {
    @Test
    fun `known values and leading zeros`() {
        assertEquals("", Base58.encode(ByteArray(0)))
        assertEquals("StV1DL6CwTryKyV", Base58.encode("hello world".toByteArray()))
        assertContentEquals("hello world".toByteArray(), Base58.decode("StV1DL6CwTryKyV"))
        assertEquals("112", Base58.encode(byteArrayOf(0, 0, 1)))
        assertContentEquals(byteArrayOf(0, 0, 1), Base58.decode("112"))
        assertContentEquals(ByteArray(32), Base58.decode(SolanaPrograms.SYSTEM))
        assertEquals(SolanaPrograms.SYSTEM, Base58.encode(ByteArray(32)))
        assertFailsWith<IllegalArgumentException> { Base58.decode("0OIl") }
        assertNull(Base58.decodeOrNull("StV1DL6CwTryKyV", 32))
        val random = java.util.Random(7)
        repeat(200) {
            val b = ByteArray(random.nextInt(40)).also { random.nextBytes(it) }
            if (b.isNotEmpty() && random.nextBoolean()) b[0] = 0
            assertContentEquals(b, Base58.decode(Base58.encode(b)))
        }
    }
}

class ProgramAddressTest {
    @Test
    fun `curve check`() {
        // ed25519 base point (y = 4/5) is on the curve
        val base = ByteArray(32) { 0x66 }.also { it[0] = 0x58 }
        assertTrue(ProgramAddress.isOnCurve(base))
        val (pda, bump) = ProgramAddress.find(listOf("seed".toByteArray()), Base58.decode(SolanaPrograms.ASSOCIATED_TOKEN))
        assertTrue(!ProgramAddress.isOnCurve(pda))
        assertTrue(bump in 0..255)
    }
}

class SolanaTransactionTest {
    private val feePayer = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4"

    @Test
    fun `short-vec`() {
        fun enc(n: Int) = ByteArrayOutputStream().also { SolanaTransactions.writeShortVec(it, n) }.toByteArray()
        assertContentEquals(byteArrayOf(0), enc(0))
        assertContentEquals(byteArrayOf(0x7f), enc(127))
        assertContentEquals(byteArrayOf(0x80.toByte(), 0x01), enc(128))
        assertContentEquals(byteArrayOf(0xff.toByte(), 0x7f), enc(16383))
        assertContentEquals(byteArrayOf(0x80.toByte(), 0x80.toByte(), 0x01), enc(16384))
    }

    @Test
    fun `address order is fee payer, signers, writable, then collation`() {
        val ord = listOf("b1", "B1", "a2", "A1", "11", "9z", "Ab").sortedWith(SolanaTransactions.ADDRESS_ORDER)
        assertEquals(listOf("11", "9z", "A1", "a2", "Ab", "b1", "B1"), ord)
    }

    @Test
    fun `compiles a v0 message with the fee payer slot first`() {
        val payer = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
        val mint = KnownMints.USDC_DEVNET
        val src = ProgramAddress.associatedTokenAddress(payer, mint, SolanaPrograms.TOKEN)
        val dst = ProgramAddress.associatedTokenAddress(feePayer, mint, SolanaPrograms.TOKEN)
        val ixs = listOf(
            SolanaInstructions.setComputeUnitLimit(20_000),
            SolanaInstructions.setComputeUnitPrice(1),
            SolanaInstructions.transferChecked(SolanaPrograms.TOKEN, src, mint, dst, payer, BigInteger("1000"), 6),
            SolanaInstructions.memo("abc".toByteArray()),
        )
        val blockhash = "EZ3rST5dvHmbanh75jc4PuLfV96vp9fEYBVeNk4FfM1k"
        val m = SolanaTransactions.compileV0(feePayer, ixs, blockhash)
        assertEquals(feePayer, m.staticAccounts[0])
        assertEquals(payer, m.staticAccounts[1])
        assertEquals(2, m.numRequiredSignatures)
        assertEquals(1, m.numReadonlySignedAccounts)
        assertEquals(4, m.numReadonlyUnsignedAccounts) // mint, compute budget, token, memo
        assertEquals(setOf(src, dst), m.staticAccounts.subList(2, 4).toSet())
        assertEquals(m.staticAccounts.subList(4, 8), m.staticAccounts.subList(4, 8).sortedWith(SolanaTransactions.ADDRESS_ORDER))
        assertEquals(0x80, m.bytes[0].toInt() and 0xff)
        assertContentEquals(byteArrayOf(2, 1, 4), m.bytes.copyOfRange(1, 4))

        val sig = ByteArray(64) { 7 }
        val wire = SolanaTransactions.wire(m, mapOf(payer to sig))
        assertEquals(2, wire[0].toInt())
        assertContentEquals(ByteArray(64), wire.copyOfRange(1, 65))
        assertContentEquals(sig, wire.copyOfRange(65, 129))
        assertContentEquals(m.bytes, wire.copyOfRange(129, wire.size))
    }
}

class ExactSvmTest {
    private val payTo = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
    private val feePayer = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4"
    private val split1 = "3pF8Kg2aHbNvJkLMwEqR7YtDxZ5sGhJn4UV6mWcXrT9A"

    private fun req(amount: String = "1050000", extraMore: String = "", version: Int = 2): PaymentRequirements {
        val amountKey = if (version == 1) "maxAmountRequired" else "amount"
        val network = if (version == 1) "solana-devnet" else "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
        return PaymentRequirements(
            Json.parseToJsonElement(
                """{"scheme":"exact","network":"$network","$amountKey":"$amount","asset":"${KnownMints.USDC_DEVNET}",
                "payTo":"$payTo","maxTimeoutSeconds":60,"extra":{"feePayer":"$feePayer"$extraMore}}""",
            ).jsonObject,
            version,
        )
    }

    @Test
    fun `legs without and with splits`() {
        assertEquals(listOf(ExactSvm.PaymentLeg(payTo, BigInteger("1050000"), true, false)), ExactSvm.paymentLegs(req()))
        val legs = ExactSvm.paymentLegs(
            req(extraMore = ""","ataCreationRequired":true,"splits":[{"payTo":"$split1","amount":"50000","memo":"platform fee"}]"""),
        )
        assertEquals(
            listOf(
                ExactSvm.PaymentLeg(payTo, BigInteger("1000000"), true, true),
                ExactSvm.PaymentLeg(split1, BigInteger("50000"), false, false),
            ),
            legs,
        )
    }

    @Test
    fun `invalid splits are unsupported`() {
        for (extra in listOf(
            ""","splits":{}""",
            ""","splits":[{"payTo":"$payTo","amount":"1"}]""",
            ""","splits":[{"payTo":"$split1","amount":"1050000"}]""",
            ""","splits":[{"payTo":"$split1","amount":"0"}]""",
            ""","splits":[{"payTo":"$split1","amount":"01"}]""",
            ""","splits":[{"payTo":"$split1","amount":"18446744073709551616"}]""",
            ""","splits":[{"payTo":"not-base58","amount":"1"}]""",
            ""","splits":[{"payTo":"$split1","amount":"1","ataCreationRequired":"yes"}]""",
            ""","ataCreationRequired":1""",
        )) {
            assertNotNull(ExactSvm.unsupportedReason(req(extraMore = extra)), extra)
        }
        assertNotNull(ExactSvm.unsupportedReason(req(amount = "0")))
        assertNull(ExactSvm.unsupportedReason(req(amount = "0", version = 1)))
    }

    @Test
    fun `transaction versions`() {
        fun ver(json: String?) = ExactSvm.transactionVersion(json?.let { Json.parseToJsonElement(it).jsonObject })
        assertEquals(0, ver(null))
        assertEquals(0, ver("""{}"""))
        assertEquals(0, ver("""{"transactionVersions":[0]}"""))
        assertEquals(0, ver("""{"transactionVersions":[0,1]}"""))
        for (bad in listOf("""[1]""", """[]""", """["0"]""", """[0,"legacy"]""", """[0,null]""", """[0,2]""", "null", "0")) {
            assertFailsWith<IllegalArgumentException>(bad) { ver("""{"transactionVersions":$bad}""") }
        }
    }

    @Test
    fun `memo is the seller memo or a random hex nonce`() {
        assertEquals("pi_123", String(ExactSvm.memo(req(extraMore = ""","memo":"pi_123""""), ByteArray(16))))
        assertEquals("00".repeat(15) + "ff", String(ExactSvm.memo(req(), ByteArray(16).also { it[15] = -1 })))
        assertNotNull(ExactSvm.unsupportedReason(req(extraMore = ""","memo":"${"x".repeat(257)}"""")))
    }

    @Test
    fun `payload has an empty fee payer slot and the client's signature`() {
        val signer = object : SolanaSigner {
            override val publicKey = "GsbwXfJraMomNxBcjYLcG3mxkBUiyWXAB32fGbSMQRdW"
            var signed: ByteArray? = null
            override fun signMessage(message: ByteArray): ByteArray {
                signed = message
                return ByteArray(64) { 9 }
            }
        }
        val r = req(extraMore = ""","splits":[{"payTo":"$split1","amount":"50000","ataCreationRequired":true}]""")
        val payload = ExactSvm.createPayload(
            signer, r, MintInfo(SolanaPrograms.TOKEN, 6), "EZ3rST5dvHmbanh75jc4PuLfV96vp9fEYBVeNk4FfM1k", "memo".toByteArray(),
        )
        val wire = Base64.getDecoder().decode(payload["transaction"]!!.jsonPrimitive.content)
        assertEquals(2, wire[0].toInt())
        assertContentEquals(ByteArray(64), wire.copyOfRange(1, 65))
        assertContentEquals(ByteArray(64) { 9 }, wire.copyOfRange(65, 129))
        assertContentEquals(signer.signed, wire.copyOfRange(129, wire.size))
        assertFailsWith<IllegalArgumentException> {
            ExactSvm.createPayload(signer, r, MintInfo("11111111111111111111111111111111", 6), "EZ3rST5dvHmbanh75jc4PuLfV96vp9fEYBVeNk4FfM1k", ByteArray(1))
        }
    }
}
