package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.internal.PlugJson
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.net.URI
import java.util.Base64

/** HTTP transport of x402 (`specs/transports-v2/http.md`, `specs/transports-v1/http.md`). */
public object X402Http {
    /** v2, server to client: base64 `PaymentRequired`. */
    public const val PAYMENT_REQUIRED: String = "PAYMENT-REQUIRED"

    /** v2, client to server: base64 `PaymentPayload`. */
    public const val PAYMENT_SIGNATURE: String = "PAYMENT-SIGNATURE"

    /** v2, server to client: base64 `SettlementResponse`. */
    public const val PAYMENT_RESPONSE: String = "PAYMENT-RESPONSE"

    /** v1, client to server: base64 payment payload. */
    public const val X_PAYMENT: String = "X-PAYMENT"

    /** v1, server to client: base64 `SettlementResponse`. */
    public const val X_PAYMENT_RESPONSE: String = "X-PAYMENT-RESPONSE"

    /** Largest 402 body read for a v1 `PaymentRequired`. */
    public const val MAX_BODY_BYTES: Long = 1L shl 20

    /** Base64 (standard alphabet, padded) of the compact UTF-8 JSON. */
    @JvmStatic
    public fun encodeHeader(json: JsonElement): String =
        Base64.getEncoder().encodeToString(json.toString().toByteArray(Charsets.UTF_8))

    /** Decodes a base64 JSON header value (standard or URL-safe alphabet, padding optional). */
    @JvmStatic
    public fun decodeHeader(value: String): JsonElement {
        val trimmed = value.trim()
        val bytes = try {
            Base64.getDecoder().decode(trimmed)
        } catch (e: IllegalArgumentException) {
            try {
                Base64.getUrlDecoder().decode(trimmed)
            } catch (e2: IllegalArgumentException) {
                throw X402ProtocolException("payment header is not base64", e)
            }
        }
        return parseJson(String(bytes, Charsets.UTF_8))
    }

    /**
     * Reads the `PaymentRequired` of a 402 response: the v2 `PAYMENT-REQUIRED` header if present,
     * else a v1 JSON body (`{ "x402Version": 1, "accepts": [...] }`). [body] is only called for v1.
     */
    @JvmStatic
    public fun parsePaymentRequired(header: (String) -> String?, body: () -> String?): PaymentRequired =
        parsePaymentRequiredOrNull(header, body)
            ?: throw X402ProtocolException("402 without a PAYMENT-REQUIRED header or an x402 v1 body")

    /**
     * Like [parsePaymentRequired], but returns null for a 402 that carries no x402 data (no
     * `PAYMENT-REQUIRED` header and no `{ "x402Version": 1, ... }` body): such a response goes back to
     * the caller unchanged. A present but malformed `PAYMENT-REQUIRED` (or malformed v1 body) still
     * throws [X402ProtocolException] (spec 2).
     */
    @JvmStatic
    public fun parsePaymentRequiredOrNull(header: (String) -> String?, body: () -> String?): PaymentRequired? {
        val encoded = header(PAYMENT_REQUIRED)
        if (!encoded.isNullOrBlank()) {
            val required = PaymentRequired.fromJson(decodeHeader(encoded))
            if (required.x402Version != 2) {
                throw X402ProtocolException("PAYMENT-REQUIRED carries x402Version ${required.x402Version}, expected 2")
            }
            return required
        }
        val text = body() ?: return null
        val json = try {
            parseJson(text)
        } catch (e: X402ProtocolException) {
            return null
        }
        val version = ((json as? JsonObject)?.get("x402Version") as? JsonPrimitive)?.content
        if (version != "1") return null
        return PaymentRequired.fromJson(json)
    }

    private val LOOPBACK_HOSTS = setOf("localhost", "127.0.0.1", "[::1]", "::1", "[0:0:0:0:0:0:0:1]")

    /**
     * True for an `http:` URL whose host is not loopback (`localhost`, `127.0.0.1`, `::1`): paying
     * for it needs `allowHttp` in the policy (spec 3.2 step 0).
     */
    @JvmStatic
    public fun isInsecureOrigin(url: String): Boolean {
        val uri = try {
            URI(url)
        } catch (e: Exception) {
            throw IllegalArgumentException("not a URL", e)
        }
        if (uri.scheme?.lowercase() != "http") return false
        return uri.host?.lowercase() !in LOOPBACK_HOSTS
    }

    /** Reads `PAYMENT-RESPONSE` (or `X-PAYMENT-RESPONSE`); null when absent or unreadable. */
    @JvmStatic
    public fun parseSettleResponse(header: (String) -> String?): SettleResponse? {
        val encoded = header(PAYMENT_RESPONSE)?.takeIf { it.isNotBlank() }
            ?: header(X_PAYMENT_RESPONSE)?.takeIf { it.isNotBlank() }
            ?: return null
        return try {
            SettleResponse.fromJsonOrNull(decodeHeader(encoded))
        } catch (e: X402ProtocolException) {
            null
        }
    }

    /**
     * The origin of a URL: scheme, host and port only (the port only when it is not the scheme's
     * default). Receipts store this and never the full URL.
     */
    @JvmStatic
    public fun origin(url: String): String {
        val uri = try {
            URI(url)
        } catch (e: Exception) {
            throw IllegalArgumentException("not a URL", e)
        }
        val scheme = uri.scheme?.lowercase() ?: throw IllegalArgumentException("URL has no scheme")
        val host = uri.host?.lowercase() ?: throw IllegalArgumentException("URL has no host")
        val defaultPort = when (scheme) {
            "http", "ws" -> 80
            "https", "wss" -> 443
            else -> -1
        }
        val port = uri.port
        return if (port == -1 || port == defaultPort) "$scheme://$host" else "$scheme://$host:$port"
    }

    private fun parseJson(text: String): JsonElement = try {
        PlugJson.parseToJsonElement(text)
    } catch (e: SerializationException) {
        throw X402ProtocolException("not JSON", e)
    } catch (e: IllegalArgumentException) {
        throw X402ProtocolException("not JSON", e)
    }
}
