package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.internal.PlugJson
import io.github.samuelsramko.plug402.internal.isAbsentOrNull
import io.github.samuelsramko.plug402.internal.parseAmount
import io.github.samuelsramko.plug402.internal.string
import kotlinx.serialization.SerialName
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.longOrNull
import java.io.File
import java.math.BigInteger
import java.nio.file.Files
import java.nio.file.Path

/** What the policy says about one payment option (spec 3.1). */
@Serializable
public enum class Decision(public val code: String) {
    @SerialName("allow")
    ALLOW("allow"),

    @SerialName("ask")
    ASK("ask"),

    @SerialName("deny")
    DENY("deny"),
    ;

    override fun toString(): String = code
}

/** Reason codes of spec 3.1 and 3.2. */
public enum class Reason(public val code: String) {
    /** Spec 3.2 step 0: a non-loopback `http:` origin and the policy does not set `allowHttp`. */
    INSECURE_ORIGIN("insecure-origin"),
    INVALID_REQUIREMENT("invalid-requirement"),
    SCHEME_NOT_ALLOWED("scheme-not-allowed"),

    /**
     * Spec 3.1 step 1a (a transfer method other than EIP-3009, an unknown `paymentFlow`) and
     * spec 3.2 step 1: an option this client cannot pay (no signer for its chain, scheme fields it
     * cannot build a payment from, no Solana transaction version 0).
     */
    UNSUPPORTED("unsupported"),
    NETWORK_NOT_ALLOWED("network-not-allowed"),
    PAYTO_NOT_ALLOWED("payto-not-allowed"),
    NO_LIMIT("no-limit"),
    OVER_PER_REQUEST("over-per-request"),
    OVER_DAILY("over-daily"),
    RATE_LIMITED("rate-limited"),
    NEEDS_APPROVAL("needs-approval"),
    WITHIN_POLICY("within-policy"),
    ;

    override fun toString(): String = code

    public companion object {
        @JvmStatic
        public fun fromCode(code: String): Reason =
            entries.firstOrNull { it.code == code } ?: throw IllegalArgumentException("unknown reason code")
    }
}

/**
 * A policy decision with its reason code. [ruleIndex] is the index in [SpendPolicy.limits] of the
 * limit rule steps 5 to 9 checked the payment against (the first rule matching its network and
 * asset); null when the answer came before step 5. Receipts record it as [ruleRef].
 */
public data class PolicyDecision(val decision: Decision, val reason: Reason, val ruleIndex: Int? = null) {
    /** [ruleIndex] as a receipt writes it: `limits[i]`, or null (spec 4). */
    public val ruleRef: String?
        get() = ruleIndex?.let { "limits[$it]" }

    public companion object {
        @JvmStatic
        public fun deny(reason: Reason): PolicyDecision = PolicyDecision(Decision.DENY, reason)
    }
}

/** The ledger state a decision depends on (spec 3.3). */
public data class SpendState(
    /** Sum of today's (UTC) non-failed receipts for the same network and asset. */
    val spentToday: BigInteger,
    /** Non-failed receipts in the last 60 seconds, across all networks and assets. */
    val paymentsLastMinute: Int,
) {
    public companion object {
        @JvmField
        public val EMPTY: SpendState = SpendState(BigInteger.ZERO, 0)
    }
}

/** Thrown when a policy document does not match `spec/policy.schema.json`. */
public class InvalidPolicyException(message: String, cause: Throwable? = null) : IllegalArgumentException(message, cause)

/** One limit rule (spec 3). Amounts are in the asset's atomic units. */
public class LimitRule(
    /** An exact CAIP-2 id, a namespace wildcard (`eip155:*`, `solana:*`) or `*`. */
    public val network: String,
    /** An exact asset id (EVM case-insensitive, Solana exact) or `*`. */
    public val asset: String,
    public val maxPerRequest: BigInteger,
    public val maxPerDay: BigInteger? = null,
    public val askAbove: BigInteger? = null,
) {
    init {
        if (!NETWORK_PATTERN.matches(network)) throw InvalidPolicyException("limit network '$network' is not a CAIP-2 id or wildcard")
        if (asset.isEmpty()) throw InvalidPolicyException("limit asset is empty")
        for ((name, v) in listOf("maxPerRequest" to maxPerRequest, "maxPerDay" to maxPerDay, "askAbove" to askAbove)) {
            if (v != null && v.signum() < 0) throw InvalidPolicyException("limit $name is negative")
        }
    }

    /** True when this rule covers [network] and [asset]. */
    public fun matches(network: String, asset: String): Boolean {
        val networkMatches = when {
            this.network == "*" -> true
            this.network.endsWith(":*") -> network.startsWith(this.network.dropLast(1))
            else -> this.network == network
        }
        if (!networkMatches) return false
        return this.asset == "*" || Networks.sameAddress(network, this.asset, asset)
    }

    override fun toString(): String =
        "LimitRule($network, $asset, maxPerRequest=$maxPerRequest, maxPerDay=$maxPerDay, askAbove=$askAbove)"

    internal companion object {
        val NETWORK_PATTERN = Regex("^(\\*|[-a-z0-9]{3,8}:(\\*|[-_a-zA-Z0-9]{1,32}))$")
    }
}

/**
 * A spend policy (spec 3, schema `spec/policy.schema.json`). Default deny: a payment that no
 * limit rule covers is refused.
 */
public class SpendPolicy(
    /** CAIP-2 ids the client may pay on (exact match). */
    public val networks: List<String>,
    public val limits: List<LimitRule>,
    public val schemes: List<String> = listOf("exact"),
    /** Null means any recipient; a list is an allowlist. */
    public val payTo: List<String>? = null,
    public val maxPaymentsPerMinute: Int? = null,
    /** Allow paying for non-loopback `http:` origins (spec 3.2 step 0). */
    public val allowHttp: Boolean = false,
) {
    init {
        if (networks.any { it.length < 3 }) throw InvalidPolicyException("a network id is shorter than 3 characters")
        if (networks.toSet().size != networks.size) throw InvalidPolicyException("networks has duplicates")
        if (schemes.toSet().size != schemes.size) throw InvalidPolicyException("schemes has duplicates")
        if (payTo != null && payTo.any { it.isEmpty() }) throw InvalidPolicyException("payTo has an empty address")
        if (maxPaymentsPerMinute != null && maxPaymentsPerMinute < 1) throw InvalidPolicyException("maxPaymentsPerMinute must be at least 1")
    }

    /** The first limit rule that covers [network] and [asset], in order. */
    public fun ruleFor(network: String, asset: String): LimitRule? = limits.firstOrNull { it.matches(network, asset) }

    /** The index in [limits] of the first rule that covers [network] and [asset], or null. */
    public fun ruleIndexFor(network: String, asset: String): Int? =
        limits.indexOfFirst { it.matches(network, asset) }.takeIf { it >= 0 }

    /** Set by [fromJson]: the hash of the document as loaded. */
    private var loadedHash: String? = null

    private val builtHash: String by lazy { CanonicalJson.documentHash(toDocument()) }

    /**
     * The policy hash every receipt records (spec 4.1): `"sha256:"` and the hex SHA-256 of the
     * RFC 8785 form of the policy document, `null` members dropped. For a policy read with
     * [fromJson] or [fromFile] it is the hash of that document, computed once when it is loaded; a
     * policy built in code is hashed as its minimal document, [toDocument].
     */
    public val policyHash: String
        get() = loadedHash ?: builtHash

    /**
     * The minimal JSON document of this policy (`spec/policy.schema.json`), as a policy built in
     * code is hashed (spec 4.1 step 1): members at their default (`schemes` of `["exact"]`, `payTo`
     * null, `allowHttp` false) and unset optional members are left out.
     */
    public fun toDocument(): JsonObject = buildJsonObject {
        put("version", 1)
        putJsonArray("networks") { networks.forEach { add(it) } }
        if (schemes != listOf("exact")) putJsonArray("schemes") { schemes.forEach { add(it) } }
        payTo?.let { list -> putJsonArray("payTo") { list.forEach { add(it) } } }
        putJsonArray("limits") {
            limits.forEach { rule ->
                addJsonObject {
                    put("network", rule.network)
                    put("asset", rule.asset)
                    put("maxPerRequest", rule.maxPerRequest.toString())
                    rule.maxPerDay?.let { put("maxPerDay", it.toString()) }
                    rule.askAbove?.let { put("askAbove", it.toString()) }
                }
            }
        }
        maxPaymentsPerMinute?.let { put("maxPaymentsPerMinute", it) }
        if (allowHttp) put("allowHttp", true)
    }

    /** Decides one payment option given the current [state] (spec 3.1; the first matching step wins). */
    public fun decide(requirement: PaymentRequirements, state: SpendState): PolicyDecision {
        val scheme = requirement.scheme
        val payTo = requirement.payTo
        val asset = requirement.asset
        val amount = requirement.amount
        // 0. missing (or empty, or mistyped) fields, an invalid amount, no positive maxTimeoutSeconds
        if (!requirement.isWellFormed || scheme == null || asset == null || payTo == null || amount == null) {
            return PolicyDecision.deny(Reason.INVALID_REQUIREMENT)
        }
        // 1. scheme
        if (scheme !in schemes) return PolicyDecision.deny(Reason.SCHEME_NOT_ALLOWED)
        // 1a. a transfer method or payment flow outside v0.1
        if (outsideV01(requirement.extra)) return PolicyDecision.deny(Reason.UNSUPPORTED)
        // 2. network (an unsupported v1 name has no CAIP-2 id)
        val network = requirement.network
        if (network == null || network !in networks) return PolicyDecision.deny(Reason.NETWORK_NOT_ALLOWED)
        // 3. recipient allowlist, for payTo and every split recipient
        if (!recipientsAllowed(network, payTo, requirement.extra)) {
            return PolicyDecision.deny(Reason.PAYTO_NOT_ALLOWED)
        }
        // 4. a limit rule must cover the payment
        val index = ruleIndexFor(network, asset) ?: return PolicyDecision.deny(Reason.NO_LIMIT)
        val rule = limits[index]
        // 5. per request
        if (amount > rule.maxPerRequest) return PolicyDecision(Decision.DENY, Reason.OVER_PER_REQUEST, index)
        // 6. per day
        if (rule.maxPerDay != null && state.spentToday + amount > rule.maxPerDay) {
            return PolicyDecision(Decision.DENY, Reason.OVER_DAILY, index)
        }
        // 7. rate
        if (maxPaymentsPerMinute != null && state.paymentsLastMinute >= maxPaymentsPerMinute) {
            return PolicyDecision(Decision.DENY, Reason.RATE_LIMITED, index)
        }
        // 8. human approval above a threshold
        if (rule.askAbove != null && amount > rule.askAbove) {
            return PolicyDecision(Decision.ASK, Reason.NEEDS_APPROVAL, index)
        }
        // 9.
        return PolicyDecision(Decision.ALLOW, Reason.WITHIN_POLICY, index)
    }

    /** Every recipient is in the allowlist: `payTo` and each `extra.splits[].payTo` (fail closed on a malformed split). */
    private fun recipientsAllowed(network: String, payTo: String, extra: JsonObject?): Boolean {
        val allow = this.payTo ?: return true
        fun allowed(address: String) = allow.any { Networks.sameAddress(network, it, address) }
        if (!allowed(payTo)) return false
        val splits = extra?.get("splits")
        if (splits.isAbsentOrNull()) return true
        val arr = splits as? JsonArray ?: return false
        return arr.all { split -> (split as? JsonObject)?.string("payTo")?.let(::allowed) ?: false }
    }

    override fun toString(): String =
        "SpendPolicy(networks=$networks, schemes=$schemes, payTo=$payTo, limits=$limits, " +
            "maxPaymentsPerMinute=$maxPaymentsPerMinute, allowHttp=$allowHttp)"

    public companion object {
        /** Payment flows of x402 v2 section 6.1; clients must not pay any other. */
        @JvmField
        public val PAYMENT_FLOWS: Set<String> = setOf("authorization", "upfront", "escrow")

        /** True when `extra.assetTransferMethod` is not EIP-3009 or `extra.paymentFlow` is unknown (spec 3.1 step 1a). */
        @JvmStatic
        public fun outsideV01(extra: JsonObject?): Boolean {
            if (extra == null) return false
            val method = extra["assetTransferMethod"]
            if (!method.isAbsentOrNull() && (method as? JsonPrimitive)?.takeIf { it.isString }?.content != "eip3009") return true
            val flow = extra["paymentFlow"]
            if (!flow.isAbsentOrNull() && (flow as? JsonPrimitive)?.takeIf { it.isString }?.content !in PAYMENT_FLOWS) return true
            return false
        }

        private val TOP_KEYS = setOf("version", "networks", "schemes", "payTo", "limits", "maxPaymentsPerMinute", "allowHttp")
        private val LIMIT_KEYS = setOf("network", "asset", "maxPerRequest", "maxPerDay", "askAbove")

        /** Parses and validates a policy JSON document. */
        @JvmStatic
        public fun fromJson(json: String): SpendPolicy {
            val element = try {
                PlugJson.parseToJsonElement(json)
            } catch (e: SerializationException) {
                throw InvalidPolicyException("policy is not JSON", e)
            }
            return fromJson(element)
        }

        /** Validates a policy JSON object. */
        @JvmStatic
        public fun fromJson(json: JsonElement): SpendPolicy {
            val obj = json as? JsonObject ?: throw InvalidPolicyException("policy is not a JSON object")
            (obj.keys - TOP_KEYS).firstOrNull()?.let { throw InvalidPolicyException("unknown policy property '$it'") }
            val version = obj["version"] as? JsonPrimitive
            if (version == null || version.isString || version.longOrNull != 1L) {
                throw InvalidPolicyException("policy version must be 1")
            }
            val networks = stringList(obj["networks"] ?: throw InvalidPolicyException("networks is required"), "networks")
            val schemes = obj["schemes"]?.let { stringList(it, "schemes") } ?: listOf("exact")
            val payTo = when (val p = obj["payTo"]) {
                null, JsonNull -> null
                else -> stringList(p, "payTo")
            }
            val limitsJson = obj["limits"] as? JsonArray ?: throw InvalidPolicyException("limits must be an array")
            val limits = limitsJson.mapIndexed { i, el -> limitFromJson(el, i) }
            val rate = when (val r = obj["maxPaymentsPerMinute"]) {
                null -> null
                is JsonPrimitive -> {
                    val n = if (r.isString) null else r.longOrNull
                    if (n == null || n < 1 || n > Int.MAX_VALUE) {
                        // The schema allows up to 2^53 - 1; this implementation stores an Int.
                        throw InvalidPolicyException("maxPaymentsPerMinute must be an integer from 1 to ${Int.MAX_VALUE} in plug402 for the JVM")
                    }
                    n.toInt()
                }
                else -> throw InvalidPolicyException("maxPaymentsPerMinute must be an integer >= 1")
            }
            val allowHttp = when (val h = obj["allowHttp"]) {
                null -> false
                is JsonPrimitive -> if (h.isString) null else h.booleanOrNull
                else -> null
            } ?: throw InvalidPolicyException("allowHttp must be a boolean")
            val hash = try {
                CanonicalJson.documentHash(obj)
            } catch (e: IllegalArgumentException) {
                throw InvalidPolicyException("the policy cannot be hashed: ${e.message}", e)
            }
            return SpendPolicy(
                networks = networks, limits = limits, schemes = schemes, payTo = payTo,
                maxPaymentsPerMinute = rate, allowHttp = allowHttp,
            ).also { it.loadedHash = hash }
        }

        /** Reads a policy file (UTF-8 JSON). */
        @JvmStatic
        public fun fromFile(path: Path): SpendPolicy = fromJson(String(Files.readAllBytes(path), Charsets.UTF_8))

        /** Reads a policy file (UTF-8 JSON). */
        @JvmStatic
        public fun fromFile(file: File): SpendPolicy = fromFile(file.toPath())

        private fun limitFromJson(el: JsonElement, i: Int): LimitRule {
            val o = el as? JsonObject ?: throw InvalidPolicyException("limits[$i] is not an object")
            (o.keys - LIMIT_KEYS).firstOrNull()?.let { throw InvalidPolicyException("unknown property '$it' in limits[$i]") }
            fun str(key: String, required: Boolean): String? {
                val v = o[key] ?: return if (required) throw InvalidPolicyException("limits[$i].$key is required") else null
                if (v !is JsonPrimitive || !v.isString) throw InvalidPolicyException("limits[$i].$key must be a string")
                return v.content
            }
            fun amount(key: String, required: Boolean): BigInteger? {
                val s = str(key, required) ?: return null
                return parseAmount(s) ?: throw InvalidPolicyException("limits[$i].$key is not a valid amount string")
            }
            return LimitRule(
                network = str("network", true)!!,
                asset = str("asset", true)!!,
                maxPerRequest = amount("maxPerRequest", true)!!,
                maxPerDay = amount("maxPerDay", false),
                askAbove = amount("askAbove", false),
            )
        }

        private fun stringList(el: JsonElement, name: String): List<String> {
            val arr = el as? JsonArray ?: throw InvalidPolicyException("$name must be an array")
            return arr.map {
                if (it !is JsonPrimitive || !it.isString) throw InvalidPolicyException("$name must contain strings")
                it.content
            }
        }
    }
}
