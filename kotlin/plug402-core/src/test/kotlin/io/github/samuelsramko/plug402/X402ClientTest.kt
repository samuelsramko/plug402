package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.evm.Eip712TypedData
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class X402ClientTest {
    private val usdc = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
    private val policy = SpendPolicy.fromJson(
        """{"version":1,"networks":["eip155:84532"],"limits":[
            {"network":"eip155:84532","asset":"$usdc","maxPerRequest":"100000","maxPerDay":"150000","askAbove":"50000"}],
            "maxPaymentsPerMinute":3}""",
    )

    private class CountingSigner : EvmTypedDataSigner {
        val calls = AtomicInteger()
        override val address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
        override fun signTypedData(typedData: Eip712TypedData): String {
            calls.incrementAndGet()
            return "0x" + "22".repeat(64) + "1c"
        }
    }

    private fun entry(amount: String, network: String = "eip155:84532", asset: String = usdc) =
        """{"scheme":"exact","network":"$network","amount":"$amount","asset":"$asset",
            "payTo":"0x1111111111111111111111111111111111111111","maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2"}}"""

    private fun required(vararg entries: String) = PaymentRequired.fromJson(
        Json.parseToJsonElement(
            """{"x402Version":2,"resource":{"url":"https://api.example.com/x"},"accepts":[${entries.joinToString(",")}],
            "extensions":{"bazaar":{"info":{"a":1},"schema":{}}}}""",
        ),
    )

    private val fixedClock = Clock.fixed(Instant.parse("2026-11-30T12:00:00Z"), ZoneOffset.UTC)

    private fun client(signer: EvmTypedDataSigner? = CountingSigner(), approval: ApprovalCallback? = null, ledger: Ledger = InMemoryLedger()) =
        x402Client(policy) {
            evmSigner(signer)
            approval(approval)
            ledger(ledger)
            clock(fixedClock)
        }

    @Test
    fun `pays the first allowed entry and writes a pending receipt first`() {
        val signer = CountingSigner()
        val c = client(signer)
        val prepared = c.preparePayment(
            "https://api.example.com/x?secret=1",
            required(entry("10000", network = "eip155:1"), entry("10000")),
        )
        assertEquals(1, prepared.index)
        assertEquals(1, signer.calls.get())
        assertEquals(X402Http.PAYMENT_SIGNATURE, prepared.headerName)
        val receipt = c.ledger.receipts().single()
        assertEquals(ReceiptStatus.PENDING, receipt.status)
        assertEquals("https://api.example.com", receipt.origin)
        assertEquals(Decision.ALLOW, receipt.decision)
        assertEquals(ApprovedBy.POLICY, receipt.approvedBy)
        assertEquals(policy.policyHash, receipt.policyHash)
        assertEquals(c.policyHash, receipt.policyHash)
        assertEquals("limits[0]", receipt.rule)
        assertEquals("2026-11-30T12:00:00.000Z", receipt.ts)

        val payload = X402Http.decodeHeader(prepared.headerValue).jsonObject
        assertEquals(2, payload["x402Version"]!!.jsonPrimitive.content.toInt())
        assertEquals(required(entry("10000")).accepts[0], payload["accepted"])
        assertEquals("https://api.example.com/x", payload["resource"]!!.jsonObject["url"]!!.jsonPrimitive.content)
        assertEquals(required().extensions, payload["extensions"])
        assertTrue((payload["payload"] as JsonObject).containsKey("signature"))
    }

    @Test
    fun `denial never calls the signer and reports every entry`() {
        val signer = CountingSigner()
        val e = assertFailsWith<PaymentDenied> {
            client(signer).preparePayment(
                "https://api.example.com/x",
                required(entry("200000"), entry("10000", network = "eip155:8453"), """{"scheme":"exact"}"""),
            )
        }
        assertEquals(0, signer.calls.get())
        assertEquals(
            listOf(Reason.OVER_PER_REQUEST, Reason.NETWORK_NOT_ALLOWED, Reason.INVALID_REQUIREMENT),
            e.entries.map { it.reason },
        )
        assertEquals(listOf(0, 1, 2), e.entries.map { it.index })
    }

    @Test
    fun `ask goes to the approval callback with read-only data`() {
        var asked: ApprovalRequest? = null
        val c = client(approval = { asked = it; true })
        val prepared = c.preparePayment("https://api.example.com:8443/x", required(entry("60000")))
        assertEquals(
            ApprovalRequest("eip155:84532", usdc, "60000", "0x1111111111111111111111111111111111111111", "exact", "https://api.example.com:8443", 2),
            asked,
        )
        assertEquals(ApprovedBy.HUMAN, prepared.receipt.approvedBy)
        assertEquals(Decision.ASK, prepared.receipt.decision)
        assertEquals(policy.policyHash, prepared.receipt.policyHash)
        assertEquals("limits[0]", prepared.receipt.rule)
    }

    /** Two rules: the first never covers USDC, the second asks above 50000 and caps the day at 100000. */
    private val secondRuleAsks = SpendPolicy.fromJson(
        """{"version":1,"networks":["eip155:84532"],"limits":[
            {"network":"eip155:84532","asset":"0x000000000000000000000000000000000000dEaD","maxPerRequest":"1"},
            {"network":"eip155:*","asset":"*","maxPerRequest":"100000","maxPerDay":"100000","askAbove":"50000"}]}""",
    )

    /** While "the human decides", another payment of [amount] lands in [ledger]. */
    private fun concurrentPayment(ledger: Ledger, amount: String) = ApprovalCallback { req ->
        ledger.record(
            Receipt(
                id = "concurrent", ts = Receipt.formatTs(fixedClock.instant()), origin = "https://other.example",
                network = req.network, asset = req.asset, amount = amount, payTo = req.payTo, scheme = "exact",
                x402Version = 2, decision = Decision.ALLOW, approvedBy = ApprovedBy.POLICY, status = ReceiptStatus.PENDING,
            ),
        )
        true
    }

    @Test
    fun `the receipt records the rule of the decision made again after approval`() {
        val ledger = InMemoryLedger()
        val c = x402Client(secondRuleAsks) {
            evmSigner(CountingSigner())
            approval(concurrentPayment(ledger, "30000"))
            ledger(ledger)
            clock(fixedClock)
        }
        val prepared = c.preparePayment("https://api.example.com/x", required(entry("60000")))
        assertEquals(Decision.ASK, prepared.receipt.decision)
        assertEquals(ApprovedBy.HUMAN, prepared.receipt.approvedBy)
        assertEquals("limits[1]", prepared.receipt.rule)
        assertEquals(secondRuleAsks.policyHash, prepared.receipt.policyHash)
        assertEquals(c.policyHash, prepared.receipt.policyHash)
        assertEquals(listOf("concurrent", prepared.receipt.id), c.ledger.receipts().map { it.id })
    }

    @Test
    fun `an approved payment over the limit when decided again is refused`() {
        val ledger = InMemoryLedger()
        val signer = CountingSigner()
        val c = x402Client(secondRuleAsks) {
            evmSigner(signer)
            approval(concurrentPayment(ledger, "50000")) // 50000 + 60000 > maxPerDay 100000
            ledger(ledger)
            clock(fixedClock)
        }
        val e = assertFailsWith<PaymentDenied> { c.preparePayment("https://api.example.com/x", required(entry("60000"))) }
        assertEquals(Reason.OVER_DAILY, e.entries.single().reason)
        assertEquals(1, e.entries.single().ruleIndex)
        assertEquals(listOf("concurrent"), c.ledger.receipts().map { it.id })
        assertEquals(0, signer.calls.get())
    }

    @Test
    fun `ask rejected or without a callback is a denial`() {
        val signer = CountingSigner()
        val rejected = assertFailsWith<PaymentDenied> {
            client(signer, approval = { false }).preparePayment("https://a.example", required(entry("60000")))
        }
        assertTrue(rejected.approvalRequested)
        assertEquals(Decision.ASK, rejected.entries.single().decision)
        val noCallback = assertFailsWith<PaymentDenied> { client(signer).preparePayment("https://a.example", required(entry("60000"))) }
        assertTrue(!noCallback.approvalRequested)
        assertEquals(0, signer.calls.get())
    }

    @Test
    fun `an allowed entry wins over an earlier ask entry`() {
        var asked = false
        val p = client(approval = { asked = true; true }).preparePayment("https://a.example", required(entry("60000"), entry("1000")))
        assertEquals(1, p.index)
        assertTrue(!asked)
    }

    @Test
    fun `no signer for the network is unsupported`() {
        val e = assertFailsWith<PaymentDenied> { client(signer = null).preparePayment("https://a.example", required(entry("1000"))) }
        assertEquals(Reason.UNSUPPORTED, e.entries.single().reason)
        assertEquals("no EVM signer configured", e.entries.single().detail)
    }

    @Test
    fun `daily budget and rate limit come from the ledger`() {
        val c = client()
        val p1 = c.preparePayment("https://a.example", required(entry("50000")))
        c.completePayment(p1, 200) { null } // no settlement header: stays pending, still counts
        val p2 = c.preparePayment("https://a.example", required(entry("50000")))
        c.failPayment(p2) // failed: does not count
        c.preparePayment("https://a.example", required(entry("50000")))
        // spent 100000 of 150000 today, 2 non-failed payments in the last minute
        val daily = assertFailsWith<PaymentDenied> { c.preparePayment("https://a.example", required(entry("50001"))) }
        assertEquals(Reason.OVER_DAILY, daily.entries.single().reason)
        c.preparePayment("https://a.example", required(entry("1")))
        val rate = assertFailsWith<PaymentDenied> { c.preparePayment("https://a.example", required(entry("1"))) }
        assertEquals(Reason.RATE_LIMITED, rate.entries.single().reason)
    }

    @Test
    fun `completion maps settlement responses to receipt status`() {
        val c = client()
        fun settle(json: String): (String) -> String? = { if (it == X402Http.PAYMENT_RESPONSE) X402Http.encodeHeader(Json.parseToJsonElement(json)) else null }
        fun pay() = c.preparePayment("https://a.example", required(entry("1")))

        val ok = c.completePayment(pay(), 200, settle("""{"success":true,"transaction":"0xabc","network":"eip155:84532"}"""))
        assertEquals(ReceiptStatus.SETTLED, ok.status)
        assertEquals("0xabc", ok.transaction)

        val failed = c.completePayment(pay(), 402, settle("""{"success":false,"errorReason":"insufficient_funds","transaction":"","network":"eip155:84532"}"""))
        assertEquals(ReceiptStatus.FAILED, failed.status)
        assertNull(failed.transaction)

        val error = c.completePayment(pay(), 500) { null }
        assertEquals(ReceiptStatus.FAILED, error.status)

        val pending = c.completePayment(pay(), 402, settle("""{"success":false,"errorReason":"settlement_pending","transaction":"0xdef","network":"eip155:84532"}"""))
        assertEquals(ReceiptStatus.PENDING, pending.status)
        assertEquals("0xdef", pending.transaction)

        // money moved: settled whatever the HTTP status (spec 3.3)
        val settledOn500 = c.completePayment(pay(), 500, settle("""{"success":true,"transaction":"0x123","network":"eip155:84532"}"""))
        assertEquals(ReceiptStatus.SETTLED, settledOn500.status)

        assertEquals(
            listOf(ReceiptStatus.SETTLED, ReceiptStatus.FAILED, ReceiptStatus.FAILED, ReceiptStatus.PENDING, ReceiptStatus.SETTLED),
            c.ledger.receipts().map { it.status },
        )
    }

    @Test
    fun `plain http to a remote host is refused unless the policy allows it`() {
        val signer = CountingSigner()
        val e = assertFailsWith<PaymentDenied> {
            client(signer).preparePayment("http://api.example.com/x", required(entry("1"), entry("2")))
        }
        assertEquals(listOf(Reason.INSECURE_ORIGIN, Reason.INSECURE_ORIGIN), e.entries.map { it.reason })
        assertEquals(0, signer.calls.get())
        // loopback hosts are fine over http
        for (url in listOf("http://localhost:8080/x", "http://127.0.0.1/x", "http://[::1]:9000/x")) {
            assertEquals(Decision.ALLOW, client().decide(url, required(entry("1"))).single().decision, url)
        }
        val allowHttp = SpendPolicy(policy.networks, policy.limits, allowHttp = true)
        val c = x402Client(allowHttp) {
            evmSigner(signer)
            clock(fixedClock)
        }
        c.preparePayment("http://api.example.com/x", required(entry("1")))
        assertEquals(1, signer.calls.get())
    }

    @Test
    fun `transfer methods and payment flows outside v0_1 are unsupported, with a detail`() {
        val permit2 = """{"scheme":"exact","network":"eip155:84532","amount":"1","asset":"$usdc",
            "payTo":"0x1111111111111111111111111111111111111111","maxTimeoutSeconds":60,
            "extra":{"name":"USDC","version":"2","assetTransferMethod":"permit2"}}"""
        val e = assertFailsWith<PaymentDenied> { client().preparePayment("https://a.example", required(permit2)) }
        assertEquals(Reason.UNSUPPORTED, e.entries.single().reason)
        assertTrue(e.entries.single().detail!!.contains("permit2"))
    }

    @Test
    fun `a signer error marks the receipt failed`() {
        val broken = object : EvmTypedDataSigner {
            override val address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
            override fun signTypedData(typedData: Eip712TypedData): String = throw IllegalStateException("device locked")
        }
        val c = client(broken)
        assertFailsWith<PaymentSigningException> { c.preparePayment("https://a.example", required(entry("1"))) }
        assertEquals(ReceiptStatus.FAILED, c.ledger.receipts().single().status)
    }

    @Test
    fun `v1 payment uses X-PAYMENT and the v1 envelope`() {
        val pr = PaymentRequired.fromJson(
            Json.parseToJsonElement(
                """{"x402Version":1,"accepts":[{"scheme":"exact","network":"base-sepolia","maxAmountRequired":"1000","asset":"$usdc",
                "payTo":"0x1111111111111111111111111111111111111111","resource":"https://a.example/x","maxTimeoutSeconds":60,
                "extra":{"name":"USDC","version":"2"}}]}""",
            ),
        )
        val c = client()
        val p = c.preparePayment("https://a.example/x", pr)
        assertEquals(X402Http.X_PAYMENT, p.headerName)
        val json = X402Http.decodeHeader(p.headerValue).jsonObject
        assertEquals(setOf("x402Version", "scheme", "network", "payload"), json.keys)
        assertEquals("base-sepolia", json["network"]!!.jsonPrimitive.content)
        assertEquals("eip155:84532", c.ledger.receipts().single().network)
        assertEquals(1, c.ledger.receipts().single().x402Version)
    }

    @Test
    fun `receipts never contain the URL path or query`() {
        val c = client()
        c.preparePayment("https://api.example.com/secret/path?token=hunter2", required(entry("1")))
        val json = c.ledger.receipts().single().toJson()
        assertTrue("secret" !in json && "hunter2" !in json && "/x" !in json)
    }
}
