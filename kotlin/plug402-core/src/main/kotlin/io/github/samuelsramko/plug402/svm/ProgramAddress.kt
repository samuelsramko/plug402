package io.github.samuelsramko.plug402.svm

import java.math.BigInteger
import java.security.MessageDigest

/** Program derived addresses and associated token accounts. */
public object ProgramAddress {
    private val P: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))

    // d = -121665 / 121666 mod p
    private val D: BigInteger = BigInteger.valueOf(-121665)
        .multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P)

    private val P_MINUS_1_HALF: BigInteger = P.subtract(BigInteger.ONE).shiftRight(1)

    private val PDA_MARKER = "ProgramDerivedAddress".toByteArray(Charsets.US_ASCII)

    /**
     * True when the 32 bytes decode to a point on the ed25519 curve (a public key can have a
     * private key; a program derived address must not). Same rule as `@solana/kit`.
     */
    @JvmStatic
    public fun isOnCurve(bytes: ByteArray): Boolean {
        if (bytes.size != 32) return false
        val le = bytes.copyOf()
        val xSign = (le[31].toInt() and 0x80) != 0
        le[31] = (le[31].toInt() and 0x7f).toByte()
        val y = BigInteger(1, le.reversedArray()).mod(P)
        val y2 = y.multiply(y).mod(P)
        val u = y2.subtract(BigInteger.ONE).mod(P)
        val v = D.multiply(y2).add(BigInteger.ONE).mod(P)
        val x2 = u.multiply(v.modInverse(P)).mod(P)
        if (x2.signum() == 0) return !xSign
        // Euler's criterion: x2 is a square mod p iff x2^((p-1)/2) == 1.
        return x2.modPow(P_MINUS_1_HALF, P) == BigInteger.ONE
    }

    /** `create_program_address`: null when the hash lands on the curve. */
    @JvmStatic
    public fun create(seeds: List<ByteArray>, programId: ByteArray): ByteArray? {
        require(seeds.size <= 16 && seeds.all { it.size <= 32 }) { "invalid seeds" }
        val sha = MessageDigest.getInstance("SHA-256")
        seeds.forEach { sha.update(it) }
        sha.update(programId)
        sha.update(PDA_MARKER)
        val hash = sha.digest()
        return if (isOnCurve(hash)) null else hash
    }

    /** `find_program_address`: the first off-curve address for bump 255 down to 0. */
    @JvmStatic
    public fun find(seeds: List<ByteArray>, programId: ByteArray): Pair<ByteArray, Int> {
        for (bump in 255 downTo 0) {
            create(seeds + byteArrayOf(bump.toByte()), programId)?.let { return it to bump }
        }
        throw IllegalStateException("no viable program address bump")
    }

    /** The associated token account of [owner] for [mint] under [tokenProgram] (all base58). */
    @JvmStatic
    public fun associatedTokenAddress(owner: String, mint: String, tokenProgram: String): String {
        val seeds = listOf(key(owner), key(tokenProgram), key(mint))
        return Base58.encode(find(seeds, key(SolanaPrograms.ASSOCIATED_TOKEN)).first)
    }

    internal fun key(address: String): ByteArray =
        Base58.decodeOrNull(address, 32) ?: throw IllegalArgumentException("not a 32-byte base58 address")
}
