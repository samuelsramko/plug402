package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.internal.PlugJson
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** Who approved a payment. */
@Serializable
public enum class ApprovedBy {
    @SerialName("policy")
    POLICY,

    @SerialName("human")
    HUMAN,
}

/** Lifecycle of a receipt (spec 3.3). */
@Serializable
public enum class ReceiptStatus {
    /** Written before the paid request is sent, so concurrent requests count it. */
    @SerialName("pending")
    PENDING,

    /** The server returned a settlement response with `success: true`. */
    @SerialName("settled")
    SETTLED,

    /** A non-2xx response, `success: false`, a transport error, or the payment could not be built. */
    @SerialName("failed")
    FAILED,
}

/**
 * One payment (spec 4). Minimal by design: the origin only (never the URL, query, headers or
 * body), and never keys, signatures or the payment payload.
 */
@OptIn(ExperimentalSerializationApi::class)
@Serializable
public data class Receipt(
    val v: Int = 1,
    /** 16 random bytes, hex. */
    val id: String,
    /** ISO-8601 UTC with milliseconds, e.g. `2026-11-30T12:00:00.000Z`. */
    val ts: String,
    /** Scheme, host and port only. */
    val origin: String,
    /** CAIP-2 (v1 names are stored mapped). */
    val network: String,
    val asset: String,
    /** Atomic units, decimal string. */
    val amount: String,
    val payTo: String,
    val scheme: String,
    val x402Version: Int,
    /** `allow` or `ask`. */
    val decision: Decision,
    val approvedBy: ApprovedBy,
    val status: ReceiptStatus,
    /** Transaction hash or Solana signature from the settlement response, or null. */
    val transaction: String? = null,
    /**
     * The policy the payment was decided under: `"sha256:"` and the hex SHA-256 of its canonical
     * JSON (spec 4.1). Set on every receipt plug402 writes; null on receipts written by 0.1
     * (and then left out of the JSON).
     */
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val policyHash: String? = null,
    /**
     * The limit rule that decided, `limits[i]` (zero-based index in the policy's `limits`, spec 4);
     * for `ask`, the rule of the decision made again after the human approved. Null on receipts
     * written by plug402 0.1 (and then left out of the JSON).
     */
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val rule: String? = null,
) {
    /** [ts] as an [Instant]. */
    public val instant: Instant
        get() = Instant.parse(ts)

    /** One compact JSON line. */
    public fun toJson(): String = PlugJson.encodeToString(serializer(), this)

    public companion object {
        private val TS_FORMAT: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

        /** Formats an instant the way receipts store it. */
        @JvmStatic
        public fun formatTs(instant: Instant): String = TS_FORMAT.format(instant)

        @JvmStatic
        public fun fromJson(json: String): Receipt = PlugJson.decodeFromString(serializer(), json)
    }
}
