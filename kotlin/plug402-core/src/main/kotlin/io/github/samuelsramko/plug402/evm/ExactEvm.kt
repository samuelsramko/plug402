package io.github.samuelsramko.plug402.evm

import io.github.samuelsramko.plug402.EvmTypedDataSigner
import io.github.samuelsramko.plug402.PaymentRequirements
import io.github.samuelsramko.plug402.internal.Hex
import io.github.samuelsramko.plug402.internal.isAbsentOrNull
import io.github.samuelsramko.plug402.internal.string
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The `exact` scheme on EVM with the EIP-3009 transfer method
 * (`specs/schemes/exact/scheme_exact_evm.md`): an EIP-712 signature over
 * `TransferWithAuthorization`, settled by the facilitator.
 */
public object ExactEvm {
    public const val PRIMARY_TYPE: String = "TransferWithAuthorization"

    public val DOMAIN_FIELDS: List<Eip712Field> = listOf(
        Eip712Field("name", "string"),
        Eip712Field("version", "string"),
        Eip712Field("chainId", "uint256"),
        Eip712Field("verifyingContract", "address"),
    )

    public val TRANSFER_WITH_AUTHORIZATION_FIELDS: List<Eip712Field> = listOf(
        Eip712Field("from", "address"),
        Eip712Field("to", "address"),
        Eip712Field("value", "uint256"),
        Eip712Field("validAfter", "uint256"),
        Eip712Field("validBefore", "uint256"),
        Eip712Field("nonce", "bytes32"),
    )

    /** How long before now a v1 authorization becomes valid, as in the official v1 clients. */
    public const val V1_VALID_AFTER_SKEW_SECONDS: Long = 600

    private val CHAIN = Regex("^eip155:(\\d{1,18})$")

    /** The chain id of an `eip155:<chainId>` network, or null. */
    @JvmStatic
    public fun chainId(network: String): Long? = CHAIN.matchEntire(network)?.groupValues?.get(1)?.toLongOrNull()

    /** Why this client cannot build an exact EIP-3009 payment for [requirement]; null when it can. */
    @JvmStatic
    public fun unsupportedReason(requirement: PaymentRequirements): String? {
        if (requirement.scheme != "exact") return "scheme ${requirement.scheme} is not supported"
        val network = requirement.network ?: return "unknown network"
        chainId(network) ?: return "network $network is not eip155:<chainId>"
        val extra = requirement.extra ?: return "extra.name and extra.version (the EIP-712 domain) are required"
        if (extra.string("name") == null || extra.string("version") == null) {
            return "extra.name and extra.version (the EIP-712 domain) are required"
        }
        val method = extra["assetTransferMethod"]
        if (!method.isAbsentOrNull() && (method as? JsonPrimitive)?.content != "eip3009") {
            return "assetTransferMethod $method is not supported (EIP-3009 only)"
        }
        val payTo = requirement.payTo
        val asset = requirement.asset
        if (payTo == null || !EvmAddress.isValid(payTo) || asset == null || !EvmAddress.isValid(asset)) {
            return "payTo and asset must be EVM addresses"
        }
        val timeout = requirement.maxTimeoutSeconds
        if (timeout == null || timeout <= 0) return "maxTimeoutSeconds must be a positive integer"
        return null
    }

    /** The EIP-712 typed data of an EIP-3009 `TransferWithAuthorization`. */
    @JvmStatic
    public fun authorizationTypedData(
        chainId: Long,
        name: String,
        version: String,
        verifyingContract: String,
        authorization: JsonObject,
    ): Eip712TypedData = Eip712TypedData(
        types = linkedMapOf(
            Eip712TypedData.DOMAIN to DOMAIN_FIELDS,
            PRIMARY_TYPE to TRANSFER_WITH_AUTHORIZATION_FIELDS,
        ),
        primaryType = PRIMARY_TYPE,
        domain = buildJsonObject {
            put("name", name)
            put("version", version)
            put("chainId", chainId)
            put("verifyingContract", EvmAddress.toChecksum(verifyingContract))
        },
        message = authorization,
    )

    /**
     * Builds the `payload` of an exact EVM payment: `{ "authorization", "signature" }`.
     *
     * The authorization is valid from `0` (v2) or `now - 600` (v1), as the official clients do,
     * until `now + maxTimeoutSeconds`. [nonce] is 32 random bytes.
     */
    @JvmStatic
    public fun createPayload(
        signer: EvmTypedDataSigner,
        requirement: PaymentRequirements,
        nowSeconds: Long,
        nonce: ByteArray,
    ): JsonObject {
        unsupportedReason(requirement)?.let { throw IllegalArgumentException(it) }
        require(nonce.size == 32) { "nonce must be 32 bytes" }
        require(EvmAddress.isValid(signer.address)) { "signer address is not an EVM address" }
        val extra = requirement.extra!!
        val validAfter = if (requirement.x402Version == 1) nowSeconds - V1_VALID_AFTER_SKEW_SECONDS else 0L
        val authorization = buildJsonObject {
            put("from", EvmAddress.toChecksum(signer.address))
            put("to", EvmAddress.toChecksum(requirement.payTo!!))
            put("value", requirement.amount!!.toString())
            put("validAfter", validAfter.toString())
            put("validBefore", (nowSeconds + requirement.maxTimeoutSeconds!!).toString())
            put("nonce", "0x" + Hex.encode(nonce))
        }
        val typedData = authorizationTypedData(
            chainId = chainId(requirement.network!!)!!,
            name = extra.string("name")!!,
            version = extra.string("version")!!,
            verifyingContract = requirement.asset!!,
            authorization = authorization,
        )
        val signature = normalizeSignature(signer.signTypedData(typedData))
        return buildJsonObject {
            put("authorization", authorization)
            put("signature", signature)
        }
    }

    /** Checks a 65-byte `r || s || v` signature and returns it as lowercase hex with `v` 27/28. */
    @JvmStatic
    public fun normalizeSignature(signature: String): String {
        val bytes = try {
            Hex.decode(signature)
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("signer returned a signature that is not hex", e)
        }
        require(bytes.size == 65) { "signer returned ${bytes.size} bytes, expected a 65-byte signature" }
        val v = bytes[64].toInt() and 0xff
        if (v == 0 || v == 1) bytes[64] = (v + 27).toByte()
        require((bytes[64].toInt() and 0xff) in 27..28) { "signature v must be 27 or 28" }
        return "0x" + Hex.encode(bytes)
    }
}
