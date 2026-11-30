package io.github.samuelsramko.plug402.svm

import io.github.samuelsramko.plug402.PaymentRequirements
import io.github.samuelsramko.plug402.SolanaSigner
import io.github.samuelsramko.plug402.internal.Hex
import io.github.samuelsramko.plug402.internal.isAbsentOrNull
import io.github.samuelsramko.plug402.internal.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.math.BigInteger
import java.util.Base64

/**
 * The `exact` scheme on Solana (`specs/schemes/exact/scheme_exact_svm.md`): a version-0
 * transaction with Compute Budget limit and price, `CreateIdempotent` for recipients marked
 * `ataCreationRequired`, one `TransferChecked` per payment leg and a Memo, partially signed by the
 * client. The facilitator (`extra.feePayer`) adds the fee payer signature and submits it.
 * Constants and instruction layout follow the official TypeScript client.
 */
public object ExactSvm {
    public const val DEFAULT_COMPUTE_UNIT_LIMIT: Long = 20_000
    public const val MAX_COMPUTE_UNITS: Long = 400_000
    public const val SPLIT_TRANSFER_COMPUTE_UNITS: Long = 15_000
    public const val ATA_CREATION_COMPUTE_UNITS: Long = 40_000
    public const val COMPUTE_UNIT_PRICE_MICROLAMPORTS: Long = 1
    public const val MAX_MEMO_BYTES: Int = 256
    public const val MAX_SPLITS: Int = 8
    public const val MAX_SPLIT_MEMO_BYTES: Int = 566

    /** Transaction versions this client builds. Version 1 (SIMD-0385) is not built yet. */
    public val SUPPORTED_TRANSACTION_VERSIONS: Set<Int> = setOf(0)

    private val U64_MAX: BigInteger = BigInteger.ONE.shiftLeft(64).subtract(BigInteger.ONE)
    private val POSITIVE = Regex("^[1-9][0-9]*$")

    /** One transfer: the primary remainder to `payTo`, or one split (spec section 5). */
    public data class PaymentLeg(
        val owner: String,
        val amount: BigInteger,
        val isPrimary: Boolean,
        val ataCreationRequired: Boolean,
    )

    /** Why this client cannot build an exact Solana payment for [requirement]; null when it can. */
    @JvmStatic
    public fun unsupportedReason(requirement: PaymentRequirements): String? = try {
        if (requirement.scheme != "exact") throw IllegalArgumentException("scheme ${requirement.scheme} is not supported")
        requirement.network ?: throw IllegalArgumentException("unknown network")
        val asset = requirement.asset ?: throw IllegalArgumentException("asset is missing")
        if (Base58.decodeOrNull(asset, 32) == null) throw IllegalArgumentException("asset is not a Solana address")
        feePayer(requirement)
        transactionVersion(requirement.extra)
        paymentLegs(requirement)
        memoFromExtra(requirement)
        null
    } catch (e: IllegalArgumentException) {
        e.message ?: "unsupported"
    }

    /** `extra.feePayer`, the facilitator's fee payer key. */
    @JvmStatic
    public fun feePayer(requirement: PaymentRequirements): String {
        val feePayer = requirement.extra?.string("feePayer")
            ?: throw IllegalArgumentException("extra.feePayer is required")
        require(Base58.decodeOrNull(feePayer, 32) != null) { "extra.feePayer is not a Solana address" }
        return feePayer
    }

    /**
     * The message version to build: the highest version both the requirements
     * (`extra.transactionVersions`, `[0]` when absent) and this client support (spec 1.5).
     */
    @JvmStatic
    public fun transactionVersion(extra: JsonObject?): Int {
        val advertised: List<Int> = if (extra == null || "transactionVersions" !in extra) {
            listOf(0)
        } else {
            val arr = extra["transactionVersions"] as? JsonArray
                ?: throw IllegalArgumentException("unsupported_transaction_version: transactionVersions must be an array")
            arr.map { el ->
                val p = el as? JsonPrimitive
                val v = if (p == null || p.isString) null else p.content.toIntOrNull()
                if (v != 0 && v != 1) {
                    throw IllegalArgumentException("unsupported_transaction_version: entries must be the integers 0 or 1")
                }
                v
            }
        }
        return advertised.filter { it in SUPPORTED_TRANSACTION_VERSIONS }.maxOrNull()
            ?: throw IllegalArgumentException("unsupported_transaction_version: the facilitator accepts $advertised; this client builds version 0")
    }

    /**
     * The payment legs. v2 applies `extra.splits` and `ataCreationRequired` (spec 5.1, 5.2):
     * the primary remainder first, then each split in order. v1 pays the whole amount to `payTo`.
     */
    @JvmStatic
    public fun paymentLegs(requirement: PaymentRequirements): List<PaymentLeg> {
        val payTo = requirement.payTo ?: throw IllegalArgumentException("payTo is missing")
        require(Base58.decodeOrNull(payTo, 32) != null) { "payTo is not a Solana address" }
        val total = requirement.amount ?: throw IllegalArgumentException("amount is not a valid amount string")
        require(total <= U64_MAX) { "amount exceeds u64" }
        if (requirement.x402Version == 1) {
            return listOf(PaymentLeg(payTo, total, isPrimary = true, ataCreationRequired = false))
        }
        require(POSITIVE.matches(requirement.amountString!!)) { "amount must be a positive integer" }
        val extra = requirement.extra ?: JsonObject(emptyMap())
        val primaryAta = flag(extra["ataCreationRequired"], "extra.ataCreationRequired")
        val rawSplits = extra["splits"]
        val splits: List<JsonElement> = when {
            rawSplits.isAbsentOrNull() -> emptyList()
            rawSplits is JsonArray -> rawSplits
            else -> throw IllegalArgumentException("invalid_exact_svm_splits_invalid: extra.splits must be an array")
        }
        require(splits.size <= MAX_SPLITS) { "invalid_exact_svm_splits_invalid: at most $MAX_SPLITS splits" }
        val seen = mutableSetOf(payTo)
        var splitTotal = BigInteger.ZERO
        val legs = splits.mapIndexed { i, raw ->
            val field = "extra.splits[$i]"
            val split = raw as? JsonObject ?: throw IllegalArgumentException("invalid_exact_svm_splits_invalid: $field must be an object")
            val owner = split.string("payTo")?.takeIf { Base58.decodeOrNull(it, 32) != null }
                ?: throw IllegalArgumentException("invalid_exact_svm_splits_invalid: $field.payTo is not a valid address")
            require(seen.add(owner)) { "invalid_exact_svm_splits_invalid: $field.payTo duplicates another recipient" }
            val amountString = split.string("amount")
            require(amountString != null && POSITIVE.matches(amountString)) {
                "invalid_exact_svm_splits_invalid: $field.amount must be a positive integer string"
            }
            val amount = BigInteger(amountString)
            require(amount <= U64_MAX) { "invalid_exact_svm_splits_invalid: $field.amount exceeds u64" }
            val memo = split["memo"]
            if (!memo.isAbsentOrNull()) {
                val m = (memo as? JsonPrimitive)?.takeIf { it.isString }?.content
                    ?: throw IllegalArgumentException("invalid_exact_svm_splits_invalid: $field.memo must be a string")
                require(m.toByteArray(Charsets.UTF_8).size <= MAX_SPLIT_MEMO_BYTES) {
                    "invalid_exact_svm_splits_invalid: $field.memo exceeds $MAX_SPLIT_MEMO_BYTES bytes"
                }
            }
            splitTotal += amount
            PaymentLeg(owner, amount, isPrimary = false, ataCreationRequired = flag(split["ataCreationRequired"], "$field.ataCreationRequired"))
        }
        require(splitTotal < total) { "split_remainder_not_positive" }
        return listOf(PaymentLeg(payTo, total - splitTotal, isPrimary = true, ataCreationRequired = primaryAta)) + legs
    }

    /** `extra.recentBlockhash` when it is 32 bytes of base58; otherwise null (fetch one). */
    @JvmStatic
    public fun blockhashHint(requirement: PaymentRequirements): String? =
        requirement.extra?.string("recentBlockhash")?.takeIf { it.isNotEmpty() && Base58.decodeOrNull(it, 32) != null }

    /**
     * The memo bytes: `extra.memo` (UTF-8, at most 256 bytes) when present, otherwise
     * [randomNonce] as lowercase hex (pass 16 random bytes).
     */
    @JvmStatic
    public fun memo(requirement: PaymentRequirements, randomNonce: ByteArray): ByteArray =
        memoFromExtra(requirement) ?: Hex.encode(randomNonce).toByteArray(Charsets.UTF_8)

    private fun memoFromExtra(requirement: PaymentRequirements): ByteArray? {
        val raw = requirement.extra?.get("memo")
        if (raw.isAbsentOrNull()) return null
        val memo = (raw as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: throw IllegalArgumentException("extra.memo must be a string")
        if (memo.isEmpty()) return null
        val bytes = memo.toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_MEMO_BYTES) { "extra.memo exceeds $MAX_MEMO_BYTES bytes" }
        return bytes
    }

    /**
     * Compiles the unsigned version-0 message of an exact payment. A leg marked
     * `ataCreationRequired` gets a fee-payer-funded `CreateIdempotent` unless [accountExists]
     * confirms its token account exists (spec 5.4).
     */
    @JvmStatic
    public fun buildMessage(
        requirement: PaymentRequirements,
        payer: String,
        mintInfo: MintInfo,
        blockhash: String,
        memo: ByteArray,
        accountExists: (String) -> Boolean = { false },
    ): CompiledMessage {
        unsupportedReason(requirement)?.let { throw IllegalArgumentException(it) }
        require(mintInfo.tokenProgram in SolanaPrograms.TOKEN_PROGRAMS) { "the asset is not owned by a known token program" }
        val mint = requirement.asset!!
        val feePayer = feePayer(requirement)
        val legs = paymentLegs(requirement)
        val program = mintInfo.tokenProgram
        val source = ProgramAddress.associatedTokenAddress(payer, mint, program)
        val creates = mutableListOf<SolanaInstruction>()
        val transfers = mutableListOf<SolanaInstruction>()
        for (leg in legs) {
            val destination = ProgramAddress.associatedTokenAddress(leg.owner, mint, program)
            if (leg.ataCreationRequired && !accountExists(destination)) {
                creates += SolanaInstructions.createAssociatedTokenIdempotent(feePayer, destination, leg.owner, mint, program)
            }
            transfers += SolanaInstructions.transferChecked(program, source, mint, destination, payer, leg.amount, mintInfo.decimals)
        }
        val computeUnitLimit = if (requirement.x402Version == 1) {
            DEFAULT_COMPUTE_UNIT_LIMIT
        } else {
            minOf(
                MAX_COMPUTE_UNITS,
                DEFAULT_COMPUTE_UNIT_LIMIT + (legs.size - 1) * SPLIT_TRANSFER_COMPUTE_UNITS + creates.size * ATA_CREATION_COMPUTE_UNITS,
            )
        }
        val instructions = listOf(
            SolanaInstructions.setComputeUnitLimit(computeUnitLimit),
            SolanaInstructions.setComputeUnitPrice(COMPUTE_UNIT_PRICE_MICROLAMPORTS),
        ) + creates + transfers + SolanaInstructions.memo(memo)
        return SolanaTransactions.compileV0(feePayer, instructions, blockhash)
    }

    /**
     * Builds and partially signs an exact payment, returning the scheme `payload`:
     * `{ "transaction": base64 wire transaction }` with the fee payer's signature slot empty.
     */
    @JvmStatic
    public fun createPayload(
        signer: SolanaSigner,
        requirement: PaymentRequirements,
        mintInfo: MintInfo,
        blockhash: String,
        memo: ByteArray,
        accountExists: (String) -> Boolean = { false },
    ): JsonObject {
        val payer = signer.publicKey
        require(Base58.decodeOrNull(payer, 32) != null) { "signer public key is not a Solana address" }
        require(payer != feePayer(requirement)) { "the signer cannot be the facilitator's fee payer" }
        val message = buildMessage(requirement, payer, mintInfo, blockhash, memo, accountExists)
        val signature = signer.signMessage(message.bytes)
        require(signature.size == 64) { "signer returned ${signature.size} bytes, expected a 64-byte ed25519 signature" }
        val wire = SolanaTransactions.wire(message, mapOf(payer to signature))
        require(wire.size <= SolanaTransactions.MAX_TRANSACTION_SIZE) {
            "transaction is ${wire.size} bytes, over the ${SolanaTransactions.MAX_TRANSACTION_SIZE}-byte limit"
        }
        return buildJsonObject { put("transaction", Base64.getEncoder().encodeToString(wire)) }
    }

    private fun flag(el: JsonElement?, name: String): Boolean {
        if (el.isAbsentOrNull()) return false
        val p = el as? JsonPrimitive
        return p?.takeIf { !it.isString }?.booleanOrNull
            ?: throw IllegalArgumentException("invalid_exact_svm_splits_invalid: $name must be a boolean")
    }
}
