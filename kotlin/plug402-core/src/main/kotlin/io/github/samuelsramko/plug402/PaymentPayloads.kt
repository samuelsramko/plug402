package io.github.samuelsramko.plug402

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The `PaymentPayload` envelope around a scheme payload (x402 spec 5.2, transports v1 and v2). */
public object PaymentPayloads {
    /**
     * v2: `{ x402Version: 2, payload, extensions?, resource?, accepted }`, where `accepted` is the
     * chosen entry exactly as the server sent it and `resource`/`extensions` are echoed from the
     * 402. v1: `{ x402Version: 1, scheme, network, payload }` with the v1 network name.
     * Keys are in the official TypeScript client's order.
     */
    @JvmStatic
    public fun build(paymentRequired: PaymentRequired, requirements: PaymentRequirements, schemePayload: JsonObject): JsonObject =
        if (paymentRequired.x402Version == 2) {
            buildJsonObject {
                put("x402Version", 2)
                put("payload", schemePayload)
                paymentRequired.extensions?.let { put("extensions", it) }
                paymentRequired.resource?.let { put("resource", it) }
                put("accepted", requirements.raw)
            }
        } else {
            buildJsonObject {
                put("x402Version", 1)
                put("scheme", requireNotNull(requirements.scheme) { "scheme is missing" })
                put("network", requireNotNull(requirements.rawNetwork) { "network is missing" })
                put("payload", schemePayload)
            }
        }

    /** `PAYMENT-SIGNATURE` for v2, `X-PAYMENT` for v1. */
    @JvmStatic
    public fun headerName(x402Version: Int): String =
        if (x402Version == 2) X402Http.PAYMENT_SIGNATURE else X402Http.X_PAYMENT
}
