package io.github.samuelsramko.plug402.svm

import io.github.samuelsramko.plug402.internal.u32le
import io.github.samuelsramko.plug402.internal.u64le
import java.io.ByteArrayOutputStream
import java.math.BigInteger

/** Program ids used by the exact scheme on Solana. */
public object SolanaPrograms {
    public const val SYSTEM: String = "11111111111111111111111111111111"
    public const val TOKEN: String = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    public const val TOKEN_2022: String = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    public const val ASSOCIATED_TOKEN: String = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
    public const val COMPUTE_BUDGET: String = "ComputeBudget111111111111111111111111111111"
    public const val MEMO: String = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"

    public val TOKEN_PROGRAMS: Set<String> = setOf(TOKEN, TOKEN_2022)
}

/** An account an instruction reads or writes. */
public data class SolanaAccountMeta(val address: String, val isSigner: Boolean, val isWritable: Boolean)

/** One instruction: program, accounts in order, data. */
public class SolanaInstruction(
    public val programId: String,
    public val accounts: List<SolanaAccountMeta>,
    public val data: ByteArray,
)

/** The instructions the exact scheme uses, encoded as their programs expect. */
public object SolanaInstructions {
    /** Compute Budget `SetComputeUnitLimit` (discriminator 2, u32). */
    @JvmStatic
    public fun setComputeUnitLimit(units: Long): SolanaInstruction {
        require(units in 0..0xffffffffL) { "units must fit a u32" }
        val data = ByteArray(5)
        data[0] = 2
        data.u32le(1, units)
        return SolanaInstruction(SolanaPrograms.COMPUTE_BUDGET, emptyList(), data)
    }

    /** Compute Budget `SetComputeUnitPrice` (discriminator 3, u64 micro-lamports per unit). */
    @JvmStatic
    public fun setComputeUnitPrice(microLamports: Long): SolanaInstruction {
        val data = ByteArray(9)
        data[0] = 3
        data.u64le(1, BigInteger.valueOf(microLamports))
        return SolanaInstruction(SolanaPrograms.COMPUTE_BUDGET, emptyList(), data)
    }

    /** SPL Token / Token-2022 `TransferChecked` (discriminator 12, u64 amount, u8 decimals). */
    @JvmStatic
    public fun transferChecked(
        tokenProgram: String,
        source: String,
        mint: String,
        destination: String,
        authority: String,
        amount: BigInteger,
        decimals: Int,
    ): SolanaInstruction {
        require(decimals in 0..255) { "decimals must fit a u8" }
        val data = ByteArray(10)
        data[0] = 12
        data.u64le(1, amount)
        data[9] = decimals.toByte()
        return SolanaInstruction(
            tokenProgram,
            listOf(
                SolanaAccountMeta(source, isSigner = false, isWritable = true),
                SolanaAccountMeta(mint, isSigner = false, isWritable = false),
                SolanaAccountMeta(destination, isSigner = false, isWritable = true),
                SolanaAccountMeta(authority, isSigner = true, isWritable = false),
            ),
            data,
        )
    }

    /** Associated Token Account `CreateIdempotent` (discriminator 1). */
    @JvmStatic
    public fun createAssociatedTokenIdempotent(
        payer: String,
        ata: String,
        owner: String,
        mint: String,
        tokenProgram: String,
    ): SolanaInstruction = SolanaInstruction(
        SolanaPrograms.ASSOCIATED_TOKEN,
        listOf(
            SolanaAccountMeta(payer, isSigner = true, isWritable = true),
            SolanaAccountMeta(ata, isSigner = false, isWritable = true),
            SolanaAccountMeta(owner, isSigner = false, isWritable = false),
            SolanaAccountMeta(mint, isSigner = false, isWritable = false),
            SolanaAccountMeta(SolanaPrograms.SYSTEM, isSigner = false, isWritable = false),
            SolanaAccountMeta(tokenProgram, isSigner = false, isWritable = false),
        ),
        byteArrayOf(1),
    )

    /** SPL Memo with no signer accounts. */
    @JvmStatic
    public fun memo(data: ByteArray): SolanaInstruction = SolanaInstruction(SolanaPrograms.MEMO, emptyList(), data)
}

/**
 * A compiled version-0 message (no address lookup tables). [bytes] is what every signer signs.
 * Signatures go in the order of the first [numRequiredSignatures] [staticAccounts].
 */
public class CompiledMessage(
    public val staticAccounts: List<String>,
    public val numRequiredSignatures: Int,
    public val numReadonlySignedAccounts: Int,
    public val numReadonlyUnsignedAccounts: Int,
    public val recentBlockhash: String,
    public val bytes: ByteArray,
) {
    /** The signer addresses, in signature-slot order (slot 0 is the fee payer). */
    public val signers: List<String> get() = staticAccounts.subList(0, numRequiredSignatures)
}

/** Version-0 message compilation and the wire format of a (partially) signed transaction. */
public object SolanaTransactions {
    public const val MAX_TRANSACTION_SIZE: Int = 1232

    /**
     * Address order of `@solana/kit`: the fee payer first, then signers before non-signers,
     * writable before read-only, then by address (an `en` collation with lower case first, which
     * for base58 is: compare ignoring case, then lower case first at the first case difference).
     */
    @JvmField
    public val ADDRESS_ORDER: Comparator<String> = Comparator { a, b ->
        val primary = a.lowercase().compareTo(b.lowercase())
        if (primary != 0) return@Comparator primary
        for (i in a.indices) {
            if (a[i] != b[i]) return@Comparator if (a[i].isLowerCase()) -1 else 1
        }
        0
    }

    /** Compiles a version-0 message whose lifetime is [recentBlockhash] (base58). */
    @JvmStatic
    public fun compileV0(feePayer: String, instructions: List<SolanaInstruction>, recentBlockhash: String): CompiledMessage {
        val blockhash = Base58.decodeOrNull(recentBlockhash, 32) ?: throw IllegalArgumentException("blockhash is not 32 bytes of base58")
        ProgramAddress.key(feePayer)

        class Role(var signer: Boolean, var writable: Boolean)
        val roles = LinkedHashMap<String, Role>()
        fun add(address: String, signer: Boolean, writable: Boolean) {
            ProgramAddress.key(address)
            val r = roles.getOrPut(address) { Role(signer, writable) }
            r.signer = r.signer || signer
            r.writable = r.writable || writable
        }
        for (ix in instructions) {
            add(ix.programId, signer = false, writable = false)
            for (m in ix.accounts) add(m.address, m.isSigner, m.isWritable)
        }
        roles.remove(feePayer)
        val ordered = listOf(feePayer) + roles.entries.sortedWith(
            compareBy<Map.Entry<String, Role>>({ !it.value.signer }, { !it.value.writable })
                .thenComparing({ it.key }, ADDRESS_ORDER),
        ).map { it.key }
        val signerRoles = roles.mapValues { it.value.signer }
        val writableRoles = roles.mapValues { it.value.writable }
        val isSigner = { a: String -> a == feePayer || signerRoles.getValue(a) }
        val isWritable = { a: String -> a == feePayer || writableRoles.getValue(a) }

        val numSigners = ordered.count(isSigner)
        val numReadonlySigned = ordered.count { isSigner(it) && !isWritable(it) }
        val numReadonlyUnsigned = ordered.count { !isSigner(it) && !isWritable(it) }
        require(numSigners <= 255 && ordered.size <= 255) { "too many accounts" }
        val index = ordered.withIndex().associate { it.value to it.index }

        val out = ByteArrayOutputStream()
        out.write(0x80) // version 0
        out.write(numSigners)
        out.write(numReadonlySigned)
        out.write(numReadonlyUnsigned)
        writeShortVec(out, ordered.size)
        for (a in ordered) out.write(ProgramAddress.key(a))
        out.write(blockhash)
        writeShortVec(out, instructions.size)
        for (ix in instructions) {
            out.write(index.getValue(ix.programId))
            writeShortVec(out, ix.accounts.size)
            for (m in ix.accounts) out.write(index.getValue(m.address))
            writeShortVec(out, ix.data.size)
            out.write(ix.data)
        }
        writeShortVec(out, 0) // address table lookups
        return CompiledMessage(ordered, numSigners, numReadonlySigned, numReadonlyUnsigned, recentBlockhash, out.toByteArray())
    }

    /**
     * The wire transaction: the signature count, one 64-byte signature per signer slot (all zero
     * for a slot not signed yet, such as the facilitator's fee payer slot) and the message.
     */
    @JvmStatic
    public fun wire(message: CompiledMessage, signatures: Map<String, ByteArray>): ByteArray {
        val out = ByteArrayOutputStream()
        writeShortVec(out, message.numRequiredSignatures)
        for (signer in message.signers) {
            val sig = signatures[signer] ?: ByteArray(64)
            require(sig.size == 64) { "a signature must be 64 bytes" }
            out.write(sig)
        }
        out.write(message.bytes)
        return out.toByteArray()
    }

    /** Solana's compact-u16 length prefix. */
    @JvmStatic
    public fun writeShortVec(out: ByteArrayOutputStream, value: Int) {
        require(value in 0..0xffff) { "short-vec length out of range" }
        var rem = value
        while (true) {
            var elem = rem and 0x7f
            rem = rem ushr 7
            if (rem == 0) {
                out.write(elem)
                return
            }
            elem = elem or 0x80
            out.write(elem)
        }
    }
}
