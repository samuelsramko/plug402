package io.github.samuelsramko.plug402

import java.io.IOException

/**
 * Base class of every plug402 error. It is an [IOException] so that HTTP client integrations
 * (OkHttp interceptors, Retrofit, Ktor) deliver it like any other transport failure.
 */
public open class X402Exception(message: String, cause: Throwable? = null) : IOException(message, cause)

/** The server's 402 (or its payment headers) could not be read as x402 v2 or v1. */
public class X402ProtocolException(message: String, cause: Throwable? = null) : X402Exception(message, cause)

/** The decision for one entry of a 402's `accepts`, by its index in the server's order. */
public data class EntryDecision(
    val index: Int,
    val decision: Decision,
    val reason: Reason,
    /** For [Reason.UNSUPPORTED]: what this client cannot do (no signer, unsupported field...). */
    val detail: String? = null,
    /** As in [PolicyDecision.ruleIndex]: the limit rule the policy decided this entry with. */
    val ruleIndex: Int? = null,
)

/**
 * Nothing in the 402's `accepts` could be paid (spec 3.2 step 4). Carries, for every entry, its
 * index and reason code. Nothing was signed and no receipt was written.
 *
 * [approvalRequested] is true when an entry was decided `ask` and the approval callback was
 * called (and rejected it); false when there was no `ask` entry or no callback.
 */
public class PaymentDenied(
    public val entries: List<EntryDecision>,
    public val approvalRequested: Boolean = false,
) : X402Exception(describe(entries, approvalRequested)) {
    private companion object {
        fun describe(entries: List<EntryDecision>, approvalRequested: Boolean): String {
            if (entries.isEmpty()) return "payment denied: the 402 offered no payment options"
            val list = entries.joinToString(", ") { "#${it.index} ${it.decision}/${it.reason}" }
            return "payment denied: $list" + if (approvalRequested) " (approval rejected)" else ""
        }
    }
}

/**
 * The server did not accept the paid retry: it answered `402` again. The request is never paid a
 * second time automatically. The receipt has been marked `failed` (or kept `pending` when the
 * server reports `settlement_pending`).
 */
public class PaymentRejected(
    public val statusCode: Int,
    public val receipt: Receipt,
    public val settleResponse: SettleResponse?,
    /** The `error` text of a new `PAYMENT-REQUIRED`, when the server sent one. */
    public val serverError: String?,
) : X402Exception(
    "the server answered $statusCode to the paid request" +
        (settleResponse?.errorReason?.let { " ($it)" } ?: serverError?.let { " ($it)" } ?: ""),
)

/** Building or signing the payment failed after the policy allowed it. The receipt was marked `failed`. */
public class PaymentSigningException(message: String, cause: Throwable? = null) : X402Exception(message, cause)
