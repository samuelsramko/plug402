package io.github.samuelsramko.plug402.okhttp

import io.github.samuelsramko.plug402.PaymentDenied
import io.github.samuelsramko.plug402.PaymentRejected
import io.github.samuelsramko.plug402.X402Client
import io.github.samuelsramko.plug402.X402Exception
import io.github.samuelsramko.plug402.X402Http
import io.github.samuelsramko.plug402.X402ProtocolException
import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

/**
 * An OkHttp application interceptor that pays x402 `402 Payment Required` responses under the
 * client's spend policy. Add it with `OkHttpClient.Builder().addInterceptor(...)`; Retrofit uses it
 * through its OkHttpClient.
 *
 * On a 402 it reads the requirements (v2 `PAYMENT-REQUIRED` header or v1 body), applies the policy
 * before anything is signed, signs, and retries the request once with `PAYMENT-SIGNATURE` (v2) or
 * `X-PAYMENT` (v1). The receipt is written `pending` before the retry and updated from the
 * settlement response. A second 402 throws [PaymentRejected]; a refusal throws [PaymentDenied].
 * Both are [IOException]s, as OkHttp expects from interceptors.
 *
 * A request that already carries a payment header is passed through untouched, and so is a 402
 * without x402 data; a malformed `PAYMENT-REQUIRED` throws [X402ProtocolException]. A request whose
 * body is one-shot cannot be retried and fails before anything is signed.
 */
public class X402Interceptor(private val client: X402Client) : Interceptor {
    @Throws(IOException::class)
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        if (request.header(X402Http.PAYMENT_SIGNATURE) != null || request.header(X402Http.X_PAYMENT) != null) {
            return chain.proceed(request)
        }
        val response = chain.proceed(request)
        if (response.code != 402) return response

        val paymentRequired = try {
            X402Http.parsePaymentRequiredOrNull(
                header = { response.header(it) },
                body = { response.peekBody(X402Http.MAX_BODY_BYTES).string() },
            )
        } catch (e: X402ProtocolException) {
            response.close()
            throw e // a malformed PAYMENT-REQUIRED is an error (spec 2)
        } ?: return response // a 402 without x402 data goes to the caller unchanged
        response.close()
        if (request.body?.isOneShot() == true) {
            throw X402Exception("the request body is one-shot and cannot be sent again with a payment")
        }
        val prepared = client.preparePayment(request.url.toString(), paymentRequired)
        val paidRequest = request.newBuilder().header(prepared.headerName, prepared.headerValue).build()
        val paid = try {
            chain.proceed(paidRequest)
        } catch (e: IOException) {
            client.failPayment(prepared)
            throw e
        } catch (e: RuntimeException) {
            client.failPayment(prepared)
            throw e
        }
        val receipt = client.completePayment(prepared, paid.code) { paid.header(it) }
        if (paid.code == 402) {
            val rejection = X402Client.rejection(paid.code, receipt) { paid.header(it) }
            paid.close()
            throw rejection
        }
        return paid
    }
}
