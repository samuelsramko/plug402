package io.github.samuelsramko.plug402.ktor

import io.github.samuelsramko.plug402.PaymentDenied
import io.github.samuelsramko.plug402.PaymentRejected
import io.github.samuelsramko.plug402.X402Client
import io.github.samuelsramko.plug402.X402Http
import io.github.samuelsramko.plug402.X402ProtocolException
import io.ktor.client.plugins.api.ClientPlugin
import io.ktor.client.plugins.api.Send
import io.ktor.client.plugins.api.createClientPlugin
import io.ktor.client.statement.bodyAsText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

/** Configuration of [X402Payments]. */
public class X402PaymentsConfig {
    /** The x402 client: spend policy, signers, ledger. Required. */
    public var client: X402Client? = null
}

/**
 * A Ktor client plugin that pays x402 `402 Payment Required` responses under the client's spend
 * policy:
 *
 * ```
 * val http = HttpClient(CIO) { install(X402Payments) { client = x402 } }
 * ```
 *
 * On a 402 it reads the requirements (v2 `PAYMENT-REQUIRED` header or v1 body), applies the policy
 * before anything is signed, signs, and sends the request once more with `PAYMENT-SIGNATURE` (v2)
 * or `X-PAYMENT` (v1). The receipt is written `pending` first and updated from the settlement
 * response. A second 402 throws [PaymentRejected]; a refusal throws [PaymentDenied]. Signing,
 * approval and ledger writes run on [Dispatchers.IO]. A request that already carries a payment
 * header, and a 402 without x402 data, pass through unchanged; a malformed `PAYMENT-REQUIRED`
 * throws [X402ProtocolException]. The request body is sent twice, so it must be repeatable (not a
 * one-shot channel).
 */
public val X402Payments: ClientPlugin<X402PaymentsConfig> = createClientPlugin("X402Payments", ::X402PaymentsConfig) {
    val x402 = requireNotNull(pluginConfig.client) { "install(X402Payments) { client = ... } is required" }

    on(Send) { request ->
        if (request.headers.contains(X402Http.PAYMENT_SIGNATURE) || request.headers.contains(X402Http.X_PAYMENT)) {
            return@on proceed(request)
        }
        val call = proceed(request)
        if (call.response.status.value != 402) return@on call

        val headers = call.response.headers
        val body = if (headers[X402Http.PAYMENT_REQUIRED].isNullOrBlank()) call.response.bodyAsText() else null
        // A malformed PAYMENT-REQUIRED throws X402ProtocolException (spec 2); a 402 without x402
        // data goes to the caller unchanged.
        val paymentRequired = X402Http.parsePaymentRequiredOrNull({ headers[it] }, { body }) ?: return@on call
        val requestUrl = request.url.buildString()
        val prepared = withContext(Dispatchers.IO) { x402.preparePayment(requestUrl, paymentRequired) }
        request.headers.set(prepared.headerName, prepared.headerValue)
        val paid = try {
            proceed(request)
        } catch (e: Throwable) {
            withContext(NonCancellable + Dispatchers.IO) { x402.failPayment(prepared) }
            throw e
        }
        val status = paid.response.status.value
        val paidHeaders = paid.response.headers
        val receipt = withContext(Dispatchers.IO) { x402.completePayment(prepared, status) { paidHeaders[it] } }
        if (status == 402) throw X402Client.rejection(status, receipt) { paidHeaders[it] }
        paid
    }
}
