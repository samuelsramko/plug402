package io.github.samuelsramko.plug402.sol4k

import io.github.samuelsramko.plug402.svm.Base58 as PlugBase58
import io.github.samuelsramko.plug402.svm.ExactSvm
import io.github.samuelsramko.plug402.svm.KnownMints
import io.github.samuelsramko.plug402.svm.MintInfo
import io.github.samuelsramko.plug402.svm.ProgramAddress
import io.github.samuelsramko.plug402.svm.SolanaPrograms
import io.github.samuelsramko.plug402.PaymentRequirements
import io.github.samuelsramko.plug402.testkit.MockX402Server
import io.github.samuelsramko.plug402.testkit.SolanaWire
import io.github.samuelsramko.plug402.testkit.TestKeys
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import org.sol4k.Keypair
import org.sol4k.PublicKey
import java.math.BigInteger
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class Sol4kTest {
    @Test
    fun `seed keys match the vectors`() {
        assertEquals(TestKeys.SOLANA_PAYER, Sol4kSolanaSigner(TestKeys.solanaKeypair(1)).publicKey)
        assertEquals(TestKeys.SOLANA_FEE_PAYER, TestKeys.solanaKeypair(2).publicKey.toBase58())
        assertEquals(TestKeys.SOLANA_PAY_TO, TestKeys.solanaKeypair(3).publicKey.toBase58())
        assertTrue("0101" !in Sol4kSolanaSigner(TestKeys.solanaKeypair(1)).toString())
    }

    @Test
    fun `ATA derivation agrees with sol4k, and keys are on the curve`() {
        val random = java.util.Random(3)
        repeat(50) {
            val owner = Keypair.generate().publicKey.toBase58()
            assertTrue(ProgramAddress.isOnCurve(PlugBase58.decode(owner)), "a real public key is on the curve")
            val mint = if (random.nextBoolean()) KnownMints.USDC_DEVNET else Keypair.generate().publicKey.toBase58()
            for (program in listOf(SolanaPrograms.TOKEN, SolanaPrograms.TOKEN_2022)) {
                val ours = ProgramAddress.associatedTokenAddress(owner, mint, program)
                val theirs = PublicKey.findProgramDerivedAddress(PublicKey(owner), PublicKey(mint), PublicKey(program)).publicKey.toBase58()
                assertEquals(theirs, ours)
                assertTrue(!ProgramAddress.isOnCurve(PlugBase58.decode(ours)))
            }
        }
    }

    @Test
    fun `partial signing puts the payer in slot 1 and leaves the fee payer slot empty`() {
        val signer = Sol4kSolanaSigner(TestKeys.solanaKeypair(1))
        val r = PaymentRequirements(MockX402Server.svmAccept(amount = "123456", memo = "inv-1"), 2)
        val payload = ExactSvm.createPayload(signer, r, MintInfo(SolanaPrograms.TOKEN, 6), TestKeys.BLOCKHASH, ExactSvm.memo(r, ByteArray(16)))
        val tx = SolanaWire.parse(Base64.getDecoder().decode(payload["transaction"]!!.jsonPrimitive.content))
        assertEquals(listOf(TestKeys.SOLANA_FEE_PAYER, TestKeys.SOLANA_PAYER), tx.accounts.subList(0, 2))
        assertContentEquals(ByteArray(64), tx.signatures[0])
        assertTrue(SolanaWire.verifyEd25519(TestKeys.SOLANA_PAYER, tx.message, tx.signatures[1]))
        val transfer = tx.instructions.single { it.program == SolanaPrograms.TOKEN }
        assertEquals(BigInteger("123456"), SolanaWire.u64le(transfer.data, 1))
        assertEquals("inv-1", String(tx.instructions.last().data))
    }

    @Test
    fun `splits and ATA creation follow the official layout`() {
        val split = TestKeys.solanaKeypair(4).publicKey.toBase58()
        val raw = MockX402Server.svmAccept(amount = "1050000").toMutableMap()
        val extra = raw["extra"]!!.jsonObject.toMutableMap()
        extra["ataCreationRequired"] = Json.parseToJsonElement("true")
        extra["splits"] = Json.parseToJsonElement("""[{"payTo":"$split","amount":"50000"}]""")
        raw["extra"] = kotlinx.serialization.json.JsonObject(extra)
        val r = PaymentRequirements(kotlinx.serialization.json.JsonObject(raw), 2)
        val signer = Sol4kSolanaSigner(TestKeys.solanaKeypair(1))
        val m = ExactSvm.buildMessage(r, signer.publicKey, MintInfo(SolanaPrograms.TOKEN, 6), TestKeys.BLOCKHASH, "m".toByteArray())
        val tx = SolanaWire.parse(io.github.samuelsramko.plug402.svm.SolanaTransactions.wire(m, emptyMap()))
        val programs = tx.instructions.map { it.program }
        assertEquals(
            listOf(SolanaPrograms.COMPUTE_BUDGET, SolanaPrograms.COMPUTE_BUDGET, SolanaPrograms.ASSOCIATED_TOKEN, SolanaPrograms.TOKEN, SolanaPrograms.TOKEN, SolanaPrograms.MEMO),
            programs,
        )
        // limit = 20000 + 1 split * 15000 + 1 creation * 40000
        assertEquals(75_000L, SolanaWire.u64le(tx.instructions[0].data.copyOf(9), 1).toLong())
        val create = tx.instructions[2]
        assertEquals(TestKeys.SOLANA_FEE_PAYER, create.accounts[0])
        assertEquals(TestKeys.SOLANA_PAY_TO, create.accounts[2])
        assertEquals(BigInteger("1000000"), SolanaWire.u64le(tx.instructions[3].data, 1))
        assertEquals(BigInteger("50000"), SolanaWire.u64le(tx.instructions[4].data, 1))
        assertEquals(SolanaWire.ata(split, TestKeys.DEVNET_USDC, SolanaPrograms.TOKEN), tx.instructions[4].accounts[2])
    }
}
