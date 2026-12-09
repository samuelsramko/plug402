package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.evm.ExactEvm
import io.github.samuelsramko.plug402.internal.Hex
import io.github.samuelsramko.plug402.svm.ExactSvm
import io.github.samuelsramko.plug402.svm.KnownMints
import io.github.samuelsramko.plug402.svm.MintInfo
import io.github.samuelsramko.plug402.svm.SolanaRpc
import kotlinx.serialization.json.JsonObject
import java.security.SecureRandom
import java.time.Clock
import java.time.Instant

/**
 * A payment built for one 402, ready to attach to the retry. [headerValue] carries the signed
 * payment: send it once and do not log it.
 */
public class PreparedPayment internal constructor(
    /** `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1). */
    public val headerName: String,
    public val headerValue: String,
    /** The `pending` receipt already written to the ledger. */
    public val receipt: Receipt,
    /** The chosen `accepts` entry. */
    public val requirements: PaymentRequirements,
    /** Its index in the server's `accepts`. */
    public val index: Int,
) {
    override fun toString(): String = "PreparedPayment($headerName, receipt=${receipt.id}, accepts[$index])"
}

/**
 * The transport-independent x402 client: decides a 402 against the spend policy, signs the chosen
 * option, keeps the receipts. HTTP integrations (`plug402-okhttp`, `plug402-ktor`) call
 * [preparePayment] on a 402, retry once with the returned header, then call [completePayment] (or
 * [failPayment] on a transport error).
 *
 * Nothing is signed before the policy allows it, and the `pending` receipt is written before the
 * paid request is sent, so concurrent requests on the same client count it.
 */
public class X402Client private constructor(builder: Builder) {
    public val policy: SpendPolicy = builder.policy

    /** The policy hash every receipt records (spec 4.1), computed once when the client is built. */
    public val policyHash: String = policy.policyHash
    public val ledger: Ledger = builder.ledger
    private val evmSigner: EvmTypedDataSigner? = builder.evmSigner
    private val solanaSigner: SolanaSigner? = builder.solanaSigner
    private val solanaRpc: SolanaRpc? = builder.solanaRpc
    private val approval: ApprovalCallback? = builder.approval
    private val mints: Map<String, MintInfo> = builder.mints.toMap()
    private val clock: Clock = builder.clock
    private val random: SecureRandom = builder.random
    private val lock = Any()

    /**
     * Decides every entry of a 402 from [requestUrl] against the policy and the ledger, without
     * paying (spec 3.2 steps 0 and 1).
     */
    public fun decide(requestUrl: String, paymentRequired: PaymentRequired): List<EntryDecision> =
        synchronized(lock) { decideAll(requestUrl, paymentRequired.requirements, ledger.receipts(), clock.instant()) }

    /** [decide] for a request over HTTPS (or to a loopback host). */
    public fun decide(paymentRequired: PaymentRequired): List<EntryDecision> =
        decide("https://localhost/", paymentRequired)

    /**
     * Chooses and signs a payment for a 402 response from [requestUrl] (spec 3.2): the first
     * entry decided `allow`; else the first `ask` entry if the approval callback approves it (and
     * it is still within limits when decided again). Over plain `http:` to a non-loopback host,
     * every entry is denied with `insecure-origin` unless the policy sets `allowHttp`.
     *
     * @throws PaymentDenied when nothing can be paid (nothing was signed).
     * @throws PaymentSigningException when building or signing failed (the receipt is `failed`).
     */
    public fun preparePayment(requestUrl: String, paymentRequired: PaymentRequired): PreparedPayment {
        val origin = X402Http.origin(requestUrl)
        val requirements = paymentRequired.requirements
        var chosen: EntryDecision? = null
        var receipt: Receipt? = null
        val decisions: List<EntryDecision>
        synchronized(lock) {
            val now = clock.instant()
            decisions = decideAll(requestUrl, requirements, ledger.receipts(), now)
            decisions.firstOrNull { it.decision == Decision.ALLOW }?.let { allow ->
                chosen = allow
                receipt = newReceipt(requirements[allow.index], origin, Decision.ALLOW, ApprovedBy.POLICY, now, allow.ruleIndex)
                    .also { ledger.record(it) }
            }
        }
        if (receipt == null) {
            val ask = decisions.firstOrNull { it.decision == Decision.ASK }
            val callback = approval
            if (ask == null || callback == null) throw PaymentDenied(decisions, approvalRequested = false)
            val r = requirements[ask.index]
            val approved = callback.approve(
                ApprovalRequest(
                    network = r.network!!,
                    asset = r.asset!!,
                    amount = r.amountString!!,
                    payTo = r.payTo!!,
                    scheme = r.scheme!!,
                    origin = origin,
                    x402Version = r.x402Version,
                ),
            )
            if (!approved) throw PaymentDenied(decisions, approvalRequested = true)
            synchronized(lock) {
                // The ledger may have moved while a person decided: decide this entry again.
                val now = clock.instant()
                val again = decideOne(ask.index, r, ledger.receipts(), now)
                if (again.decision == Decision.DENY) {
                    throw PaymentDenied(decisions.map { if (it.index == ask.index) again else it }, approvalRequested = true)
                }
                chosen = ask
                // The receipt records the rule of this second decision (spec 3.2 step 3).
                receipt = newReceipt(r, origin, Decision.ASK, ApprovedBy.HUMAN, now, again.ruleIndex).also { ledger.record(it) }
            }
        }
        val index = chosen!!.index
        val pending = receipt!!
        val r = requirements[index]
        return try {
            val json = PaymentPayloads.build(paymentRequired, r, buildPayload(r))
            PreparedPayment(PaymentPayloads.headerName(paymentRequired.x402Version), X402Http.encodeHeader(json), pending, r, index)
        } catch (e: Exception) {
            synchronized(lock) { ledger.record(pending.copy(status = ReceiptStatus.FAILED)) }
            if (e is X402Exception) throw e
            throw PaymentSigningException("could not build the payment for accepts[$index]: ${e.message}", e)
        }
    }

    /**
     * Records the outcome of the paid request (spec 3.3) and returns the updated receipt:
     * `settled` on a settlement response with `success: true`; `failed` on a non-2xx response or
     * `success: false`. A 2xx without a settlement response stays `pending` (it may have been paid),
     * and so does `success: false` with `settlement_pending` (the transaction may still land).
     */
    public fun completePayment(prepared: PreparedPayment, statusCode: Int, header: (String) -> String?): Receipt {
        val settle = X402Http.parseSettleResponse(header)
        val status = when {
            settle?.success == true -> ReceiptStatus.SETTLED
            settle != null && settle.errorReason == SETTLEMENT_PENDING -> ReceiptStatus.PENDING
            statusCode !in 200..299 -> ReceiptStatus.FAILED
            settle?.success == false -> ReceiptStatus.FAILED
            else -> ReceiptStatus.PENDING
        }
        val updated = prepared.receipt.copy(
            status = status,
            transaction = settle?.transaction?.takeIf { it.isNotEmpty() } ?: prepared.receipt.transaction,
        )
        synchronized(lock) { ledger.record(updated) }
        return updated
    }

    /** Records that the paid request failed before any response (spec 3.3): the receipt is `failed`. */
    public fun failPayment(prepared: PreparedPayment): Receipt {
        val updated = prepared.receipt.copy(status = ReceiptStatus.FAILED)
        synchronized(lock) { ledger.record(updated) }
        return updated
    }

    private fun decideAll(requestUrl: String, requirements: List<PaymentRequirements>, receipts: List<Receipt>, now: Instant): List<EntryDecision> {
        // Spec 3.2 step 0: never pay over plain http to a remote host unless the policy allows it.
        if (!policy.allowHttp && X402Http.isInsecureOrigin(requestUrl)) {
            return requirements.indices.map { EntryDecision(it, Decision.DENY, Reason.INSECURE_ORIGIN) }
        }
        return requirements.mapIndexed { i, r -> decideOne(i, r, receipts, now) }
    }

    /**
     * Spec 3.2 step 1. The policy runs first (so an entry outside the policy keeps its policy
     * reason, as `selection.json` expects); an entry it would allow or ask about but this client
     * cannot pay becomes `unsupported`.
     */
    private fun decideOne(index: Int, r: PaymentRequirements, receipts: List<Receipt>, now: Instant): EntryDecision {
        val state = LedgerState.of(receipts, r.network, r.asset, now)
        val decision = policy.decide(r, state)
        if (decision.reason == Reason.UNSUPPORTED) {
            return EntryDecision(index, Decision.DENY, Reason.UNSUPPORTED, unsupportedReason(r))
        }
        if (decision.decision != Decision.DENY) {
            unsupportedReason(r)?.let { return EntryDecision(index, Decision.DENY, Reason.UNSUPPORTED, it) }
        }
        return EntryDecision(index, decision.decision, decision.reason, ruleIndex = decision.ruleIndex)
    }

    /** Why this client cannot pay [r] (transfer method, payment flow, signer, scheme fields), or null. */
    public fun unsupportedReason(r: PaymentRequirements): String? {
        if (SpendPolicy.outsideV01(r.extra)) {
            return "assetTransferMethod ${r.extra?.get("assetTransferMethod")} / paymentFlow ${r.extra?.get("paymentFlow")} is not supported in v0.1"
        }
        return when {
            Networks.isEvm(r.network) -> if (evmSigner == null) "no EVM signer configured" else ExactEvm.unsupportedReason(r)
            Networks.isSolana(r.network) -> if (solanaSigner == null) "no Solana signer configured" else ExactSvm.unsupportedReason(r)
            else -> "network ${r.network} is not supported"
        }
    }

    private fun buildPayload(r: PaymentRequirements): JsonObject {
        val network = r.network!!
        return when {
            Networks.isEvm(network) -> ExactEvm.createPayload(evmSigner!!, r, clock.instant().epochSecond, randomBytes(32))
            Networks.isSolana(network) -> {
                val asset = r.asset!!
                val rpc = solanaRpc
                val mintInfo = mints[KnownMints.key(network, asset)]
                    ?: KnownMints.lookup(network, asset)
                    ?: rpc?.getMintInfo(network, asset)
                    ?: throw PaymentSigningException("mint $asset is unknown: configure a SolanaRpc or mintInfo(...) on the client")
                val blockhash = ExactSvm.blockhashHint(r)
                    ?: rpc?.getLatestBlockhash(network)
                    ?: throw PaymentSigningException("the 402 has no extra.recentBlockhash: configure a SolanaRpc on the client")
                val accountExists: (String) -> Boolean = { address ->
                    rpc != null && try {
                        rpc.accountExists(network, address)
                    } catch (e: Exception) {
                        false
                    }
                }
                ExactSvm.createPayload(solanaSigner!!, r, mintInfo, blockhash, ExactSvm.memo(r, randomBytes(16)), accountExists)
            }
            else -> throw PaymentSigningException("network $network is not supported")
        }
    }

    private fun newReceipt(
        r: PaymentRequirements,
        origin: String,
        decision: Decision,
        approvedBy: ApprovedBy,
        now: Instant,
        ruleIndex: Int?,
    ): Receipt =
        Receipt(
            id = Hex.encode(randomBytes(16)),
            ts = Receipt.formatTs(now),
            origin = origin,
            network = r.network!!,
            asset = r.asset!!,
            amount = r.amountString!!,
            payTo = r.payTo!!,
            scheme = r.scheme!!,
            x402Version = r.x402Version,
            decision = decision,
            approvedBy = approvedBy,
            status = ReceiptStatus.PENDING,
            transaction = null,
            policyHash = policyHash,
            rule = ruleIndex?.let { "limits[$it]" } ?: error("an allow or ask decision always has a limit rule"),
        )

    private fun randomBytes(n: Int): ByteArray = ByteArray(n).also { random.nextBytes(it) }

    /** Configures an [X402Client]. Only the policy is required; without signers nothing is paid. */
    public class Builder internal constructor(internal val policy: SpendPolicy) {
        internal var ledger: Ledger = InMemoryLedger()
        internal var evmSigner: EvmTypedDataSigner? = null
        internal var solanaSigner: SolanaSigner? = null
        internal var solanaRpc: SolanaRpc? = null
        internal var approval: ApprovalCallback? = null
        internal val mints = LinkedHashMap<String, MintInfo>()
        internal var clock: Clock = Clock.systemUTC()
        internal var random: SecureRandom = SecureRandom()

        /** Signs `eip155:*` payments. */
        public fun evmSigner(signer: EvmTypedDataSigner?): Builder = apply { evmSigner = signer }

        /** Signs `solana:*` payments. */
        public fun solanaSigner(signer: SolanaSigner?): Builder = apply { solanaSigner = signer }

        /** Fetches blockhashes and mint data when the 402 does not provide them. */
        public fun solanaRpc(rpc: SolanaRpc?): Builder = apply { solanaRpc = rpc }

        /** Where receipts go; [InMemoryLedger] by default. Use [JsonlFileLedger] to keep them. */
        public fun ledger(ledger: Ledger): Builder = apply { this.ledger = ledger }

        /** Asked for payments above `askAbove`. Without one, such payments are refused. */
        public fun approval(callback: ApprovalCallback?): Builder = apply { approval = callback }

        /** Declares a Solana mint's token program and decimals, so no RPC call is needed. */
        public fun mintInfo(network: String, mint: String, info: MintInfo): Builder =
            apply { mints[KnownMints.key(network, mint)] = info }

        /** The clock for receipt times, daily budgets, rate limits and authorization windows. */
        public fun clock(clock: Clock): Builder = apply { this.clock = clock }

        /** Source of nonces, memos and receipt ids. */
        public fun random(random: SecureRandom): Builder = apply { this.random = random }

        public fun build(): X402Client = X402Client(this)
    }

    public companion object {
        /** The `errorReason` of a settlement that was broadcast but not confirmed (x402 spec 9). */
        public const val SETTLEMENT_PENDING: String = "settlement_pending"


        @JvmStatic
        public fun builder(policy: SpendPolicy): Builder = Builder(policy)

        /**
         * The error for a paid request the server answered with 402 again. Transports throw it
         * after [completePayment].
         */
        @JvmStatic
        public fun rejection(statusCode: Int, receipt: Receipt, header: (String) -> String?): PaymentRejected {
            val settle = X402Http.parseSettleResponse(header)
            val serverError = try {
                header(X402Http.PAYMENT_REQUIRED)?.let { PaymentRequired.fromJson(X402Http.decodeHeader(it)).error }
            } catch (e: X402Exception) {
                null
            }
            return PaymentRejected(statusCode, receipt, settle, serverError)
        }
    }
}

/** Kotlin entry point: `x402Client(policy) { evmSigner(signer) }`. */
public fun x402Client(policy: SpendPolicy, configure: X402Client.Builder.() -> Unit = {}): X402Client =
    X402Client.builder(policy).apply(configure).build()
