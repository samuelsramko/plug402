package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.internal.PlugJson
import io.github.samuelsramko.plug402.internal.isAbsentOrNull
import io.github.samuelsramko.plug402.internal.nonNegativeLong
import io.github.samuelsramko.plug402.internal.obj
import io.github.samuelsramko.plug402.internal.parseAmount
import io.github.samuelsramko.plug402.internal.string
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import java.math.BigInteger

/**
 * A `PaymentRequired` response (x402 v2 header `PAYMENT-REQUIRED`, or a v1 JSON body).
 * The `accepts` entries are kept as the server sent them: a v2 payment echoes the chosen one
 * unchanged as `accepted`.
 */
public class PaymentRequired(
    public val x402Version: Int,
    public val error: String?,
    /** v2 `ResourceInfo`, echoed in the payment payload. Null for v1. */
    public val resource: JsonElement?,
    /** The raw `accepts` entries in the server's order. A non-object entry becomes `{}` (invalid). */
    public val accepts: List<JsonObject>,
    /** v2 `extensions`, echoed in the payment payload. */
    public val extensions: JsonElement?,
) {
    /** Each entry of [accepts] as normalized [PaymentRequirements]. */
    public val requirements: List<PaymentRequirements> by lazy {
        accepts.map { PaymentRequirements(it, x402Version) }
    }

    public companion object {
        /** Reads a `PaymentRequired` JSON object; throws [X402ProtocolException] when it is not one. */
        @JvmStatic
        public fun fromJson(json: JsonElement): PaymentRequired {
            val obj = json as? JsonObject ?: throw X402ProtocolException("PaymentRequired is not a JSON object")
            val versionPrimitive = obj["x402Version"] as? JsonPrimitive
            val version = versionPrimitive?.takeIf { !it.isString }?.intOrNull
                ?: throw X402ProtocolException("PaymentRequired has no numeric x402Version")
            if (version != 1 && version != 2) throw X402ProtocolException("unsupported x402Version $version")
            val accepts = obj["accepts"] as? JsonArray ?: throw X402ProtocolException("PaymentRequired has no accepts array")
            return PaymentRequired(
                x402Version = version,
                error = obj.string("error"),
                resource = obj["resource"].takeUnless { it.isAbsentOrNull() },
                accepts = accepts.map { it as? JsonObject ?: JsonObject(emptyMap()) },
                extensions = obj["extensions"].takeUnless { it.isAbsentOrNull() },
            )
        }
    }
}

/**
 * One `PaymentRequirements` entry, normalized to v2 names: for v1, `maxAmountRequired` is the
 * amount and the network name is mapped to CAIP-2 ([network] is null for an unsupported v1 name).
 * Fields that are missing or of the wrong type are null; [raw] is the entry as the server sent it.
 */
public class PaymentRequirements(
    public val raw: JsonObject,
    public val x402Version: Int,
) {
    public val scheme: String? = raw.string("scheme")?.takeIf { it.isNotEmpty() }

    /** The network as written by the server (CAIP-2 for v2, a name for v1). */
    public val rawNetwork: String? = raw.string("network")?.takeIf { it.isNotEmpty() }

    /** CAIP-2 network id; for v1 the mapped name, null when the name is not supported. */
    public val network: String? = if (x402Version == 1) rawNetwork?.let { Networks.fromV1(it) } else rawNetwork

    /** The amount string as written (`amount` in v2, `maxAmountRequired` in v1). */
    public val amountString: String? = raw.string(if (x402Version == 1) "maxAmountRequired" else "amount")

    /** The amount, or null when it is not a valid amount string. */
    public val amount: BigInteger? = parseAmount(amountString)

    public val asset: String? = raw.string("asset")?.takeIf { it.isNotEmpty() }
    public val payTo: String? = raw.string("payTo")?.takeIf { it.isNotEmpty() }
    public val maxTimeoutSeconds: Long? = raw.nonNegativeLong("maxTimeoutSeconds")
    public val extra: JsonObject? = raw.obj("extra")

    /**
     * True when the entry has every field spec 3.1 step 0 requires: non-empty `scheme`, `network`,
     * `asset` and `payTo` strings, a valid amount string and a positive integer `maxTimeoutSeconds`.
     */
    public val isWellFormed: Boolean
        get() = scheme != null && rawNetwork != null && asset != null && payTo != null && amount != null &&
            maxTimeoutSeconds != null && maxTimeoutSeconds > 0

    override fun toString(): String =
        "PaymentRequirements(v$x402Version, $scheme, $rawNetwork, amount=$amountString, asset=$asset, payTo=$payTo)"
}

/** A `SettlementResponse` from `PAYMENT-RESPONSE` (v2) or `X-PAYMENT-RESPONSE` (v1). */
@Serializable
public data class SettleResponse(
    val success: Boolean,
    val errorReason: String? = null,
    val errorMessage: String? = null,
    val payer: String? = null,
    val transaction: String? = null,
    val network: String? = null,
    val amount: String? = null,
    val extensions: JsonObject? = null,
) {
    public companion object {
        /** Reads a settlement response, or null when the JSON is not one. */
        @JvmStatic
        public fun fromJsonOrNull(json: JsonElement): SettleResponse? = try {
            PlugJson.decodeFromJsonElement(serializer(), json)
        } catch (e: IllegalArgumentException) {
            null
        }
    }
}
