package io.github.samuelsramko.plug402.testkit

import org.sol4k.Base58
import org.sol4k.PublicKey
import java.math.BigInteger
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

/**
 * An independent reader of Solana wire transactions (legacy and version 0), written for the tests
 * so that the mock server does not trust the client's own encoder.
 */
object SolanaWire {
    class Instruction(val program: String, val accounts: List<String>, val data: ByteArray)

    class Transaction(
        val signatures: List<ByteArray>,
        val message: ByteArray,
        val version: Int?,
        val numSigners: Int,
        val numReadonlySigned: Int,
        val numReadonlyUnsigned: Int,
        val accounts: List<String>,
        val blockhash: String,
        val instructions: List<Instruction>,
        val lookups: Int,
    )

    fun parse(bytes: ByteArray): Transaction {
        val r = Reader(bytes)
        val sigCount = r.shortVec()
        val sigs = List(sigCount) { r.bytes(64) }
        val messageStart = r.pos
        val first = r.u8()
        val version: Int?
        val numSigners: Int
        if (first and 0x80 != 0) {
            version = first and 0x7f
            numSigners = r.u8()
        } else {
            version = null
            numSigners = first
        }
        val roSigned = r.u8()
        val roUnsigned = r.u8()
        val accounts = List(r.shortVec()) { Base58.encode(r.bytes(32)) }
        val blockhash = Base58.encode(r.bytes(32))
        val ixs = List(r.shortVec()) {
            val program = accounts[r.u8()]
            val accts = List(r.shortVec()) { accounts[r.u8()] }
            val data = r.bytes(r.shortVec())
            Instruction(program, accts, data)
        }
        val lookups = if (version != null) r.shortVec() else 0
        require(r.pos == bytes.size) { "trailing bytes in transaction" }
        return Transaction(
            sigs, bytes.copyOfRange(messageStart, bytes.size), version, numSigners, roSigned, roUnsigned,
            accounts, blockhash, ixs, lookups,
        )
    }

    /** Verifies an ed25519 signature with the JDK's own implementation. */
    fun verifyEd25519(publicKey: String, message: ByteArray, signature: ByteArray): Boolean {
        val spki = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00) + Base58.decode(publicKey)
        val key = KeyFactory.getInstance("Ed25519").generatePublic(X509EncodedKeySpec(spki))
        return Signature.getInstance("Ed25519").run {
            initVerify(key)
            update(message)
            verify(signature)
        }
    }

    /** The associated token account, derived by sol4k. */
    fun ata(owner: String, mint: String, tokenProgram: String): String =
        PublicKey.findProgramDerivedAddress(PublicKey(owner), PublicKey(mint), PublicKey(tokenProgram)).publicKey.toBase58()

    fun u64le(data: ByteArray, offset: Int): BigInteger =
        BigInteger(1, data.copyOfRange(offset, offset + 8).reversedArray())

    private class Reader(val b: ByteArray) {
        var pos = 0
        fun u8(): Int = b[pos++].toInt() and 0xff
        fun bytes(n: Int): ByteArray = b.copyOfRange(pos, pos + n).also { pos += n }
        fun shortVec(): Int {
            var value = 0
            var shift = 0
            while (true) {
                val x = u8()
                value = value or ((x and 0x7f) shl shift)
                if (x and 0x80 == 0) return value
                shift += 7
            }
        }
    }
}
