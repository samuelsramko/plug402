package io.github.samuelsramko.plug402.okhttp

import io.github.samuelsramko.plug402.ApprovalRequest
import io.github.samuelsramko.plug402.ApprovedBy
import io.github.samuelsramko.plug402.EvmTypedDataSigner
import io.github.samuelsramko.plug402.JsonlFileLedger
import io.github.samuelsramko.plug402.Ledger
import io.github.samuelsramko.plug402.InMemoryLedger
import io.github.samuelsramko.plug402.PaymentDenied
import io.github.samuelsramko.plug402.PaymentRejected
import io.github.samuelsramko.plug402.Reason
import io.github.samuelsramko.plug402.ReceiptStatus
import io.github.samuelsramko.plug402.SolanaSigner
import io.github.samuelsramko.plug402.SpendPolicy
import io.github.samuelsramko.plug402.X402Client
import io.github.samuelsramko.plug402.X402ProtocolException
import io.github.samuelsramko.plug402.evm.Eip712TypedData
import io.github.samuelsramko.plug402.sol4k.Sol4kSolanaSigner
import io.github.samuelsramko.plug402.testkit.FixedSolanaRpc
import io.github.samuelsramko.plug402.testkit.MockX402Server
import io.github.samuelsramko.plug402.testkit.TestKeys
import io.github.samuelsramko.plug402.testkit.TestPolicies
import io.github.samuelsramko.plug402.web3j.Web3jEvmSigner
import io.github.samuelsramko.plug402.x402Client
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.IOException
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class X402InterceptorTest {
    private val servers = mutableListOf<MockWebServer>()

    @AfterEach
    fun stop() = servers.forEach { it.close() }

    private class CountingEvm(private val inner: EvmTypedDataSigner) : EvmTypedDataSigner by inner {
        val calls = AtomicInteger()
        override fun signTypedData(typedData: Eip712TypedData): String = inner.signTypedData(typedData).also { calls.incrementAndGet() }
    }

    private class CountingSolana(private val inner: SolanaSigner) : SolanaSigner by inner {
        val calls = AtomicInteger()
        override fun signMessage(message: ByteArray): ByteArray = inner.signMessage(message).also { calls.incrementAndGet() }
    }

    private val evm = CountingEvm(Web3jEvmSigner.fromPrivateKey(TestKeys.EVM_PRIVATE_KEY))
    private val solana = CountingSolana(Sol4kSolanaSigner(TestKeys.solanaKeypair(1)))
    private val rpc = FixedSolanaRpc()

    private fun serve(mock: MockX402Server): HttpUrl {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val r = mock.handle { request.headers[it] }
                return MockResponse.Builder().code(r.status).apply { r.headers.forEach { (k, v) -> addHeader(k, v) } }.body(r.body).build()
            }
        }
        server.start()
        servers += server
        return server.url("/premium/report?secret=hunter2")
    }

    private fun client(
        policy: SpendPolicy = TestPolicies.testnets,
        ledger: Ledger = InMemoryLedger(),
        approve: ((ApprovalRequest) -> Boolean)? = null,
    ): X402Client = x402Client(policy) {
        evmSigner(evm)
        solanaSigner(solana)
        solanaRpc(rpc)
        ledger(ledger)
        approval(approve)
    }

    private fun http(client: X402Client, vararg after: Interceptor): OkHttpClient =
        OkHttpClient.Builder().x402(client).apply { after.forEach { addInterceptor(it) } }.build()

    private fun get(http: OkHttpClient, url: HttpUrl) = http.newCall(Request.Builder().url(url).build()).execute()

    @Test
    fun `v2 EVM - paid retry returns 200 and the signature recovers to the payer`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept()))
        val url = serve(mock)
        val c = client()
        get(http(c), url).use { r ->
            assertEquals(200, r.code)
            assertEquals("""{"data":"premium"}""", r.body.string())
        }
        assertEquals(1, mock.unpaidRequests.get())
        assertEquals(TestKeys.EVM_ADDRESS, mock.verified.single().payer)
        val receipt = c.ledger.receipts().single()
        assertEquals(ReceiptStatus.SETTLED, receipt.status)
        assertEquals("0x" + "ab".repeat(32), receipt.transaction)
        assertEquals("http://${url.host}:${url.port}", receipt.origin)
        assertTrue("hunter2" !in receipt.toJson() && "/premium" !in receipt.toJson())
    }

    @Test
    fun `v2 Solana - partially signed transaction is accepted`() {
        val mock = MockX402Server(2, listOf(MockX402Server.svmAccept(memo = "inv-42")))
        val c = client()
        get(http(c), serve(mock)).use { assertEquals(200, it.code) }
        assertEquals(TestKeys.SOLANA_PAYER, mock.verified.single().payer)
        assertEquals(0, rpc.blockhashCalls, "the server's recentBlockhash is used")
        assertEquals(ReceiptStatus.SETTLED, c.ledger.receipts().single().status)
        assertTrue(mock.rejected.isEmpty())
    }

    @Test
    fun `v1 EVM - X-PAYMENT with the v1 envelope`() {
        val mock = MockX402Server(1, listOf(MockX402Server.evmAccept(v1 = true)))
        val c = client()
        get(http(c), serve(mock)).use { assertEquals(200, it.code) }
        assertEquals(TestKeys.EVM_ADDRESS, mock.verified.single().payer)
        val receipt = c.ledger.receipts().single()
        assertEquals(1, receipt.x402Version)
        assertEquals("eip155:84532", receipt.network)
        assertEquals(ReceiptStatus.SETTLED, receipt.status)
    }

    @Test
    fun `v1 Solana - blockhash from the RPC`() {
        val mock = MockX402Server(1, listOf(MockX402Server.svmAccept(v1 = true)))
        val c = client()
        get(http(c), serve(mock)).use { assertEquals(200, it.code) }
        assertEquals(TestKeys.SOLANA_PAYER, mock.verified.single().payer)
        assertEquals(1, rpc.blockhashCalls)
        assertEquals("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", c.ledger.receipts().single().network)
    }

    @Test
    fun `a second 402 is an error and is never paid again`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept())).apply { mode = MockX402Server.Mode.REJECT_PAID }
        val c = client()
        val e = assertFailsWith<PaymentRejected> { get(http(c), serve(mock)) }
        assertEquals(402, e.statusCode)
        assertEquals("insufficient_funds", e.settleResponse?.errorReason)
        assertEquals(1, mock.paidRequests.get())
        assertEquals(1, evm.calls.get())
        assertEquals(ReceiptStatus.FAILED, c.ledger.receipts().single().status)
    }

    @Test
    fun `a denial never calls the signer`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept(amount = "100001"), MockX402Server.svmAccept(amount = "200000")))
        val c = client()
        val e = assertFailsWith<PaymentDenied> { get(http(c), serve(mock)) }
        assertEquals(listOf(Reason.OVER_PER_REQUEST, Reason.OVER_PER_REQUEST), e.entries.map { it.reason })
        assertEquals(0, evm.calls.get())
        assertEquals(0, solana.calls.get())
        assertEquals(0, mock.paidRequests.get())
        assertTrue(c.ledger.receipts().isEmpty())
    }

    @Test
    fun `ask goes to the approval callback`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept(amount = "60000")))
        val url = serve(mock)
        val asked = mutableListOf<ApprovalRequest>()
        val c = client(approve = { asked += it; true })
        get(http(c), url).use { assertEquals(200, it.code) }
        assertEquals("60000", asked.single().amount)
        assertEquals("http://${url.host}:${url.port}", asked.single().origin)
        assertEquals(ApprovedBy.HUMAN, c.ledger.receipts().single().approvedBy)

        val rejecting = client(approve = { false })
        assertFailsWith<PaymentDenied> { get(http(rejecting), url) }
        assertEquals(1, mock.paidRequests.get())
    }

    @Test
    fun `daily budget and rate limit across requests, JSONL ledger round-trip`(@TempDir dir: Path) {
        val policy = SpendPolicy.fromJson(
            """{"version":1,"networks":["eip155:84532"],"limits":[{"network":"eip155:84532","asset":"*",
            "maxPerRequest":"10000","maxPerDay":"25000"}],"maxPaymentsPerMinute":5}""",
        )
        val file = dir.resolve("receipts.jsonl")
        val c = client(policy, JsonlFileLedger(file))
        val url = serve(MockX402Server(2, listOf(MockX402Server.evmAccept())))
        repeat(2) { get(http(c), url).use { r -> assertEquals(200, r.code) } }
        val daily = assertFailsWith<PaymentDenied> { get(http(c), url) }
        assertEquals(Reason.OVER_DAILY, daily.entries.single().reason)

        val reopened = JsonlFileLedger(file)
        assertEquals(c.ledger.receipts(), reopened.receipts())
        assertEquals(List(2) { ReceiptStatus.SETTLED }, reopened.receipts().map { it.status })
        // pending + settled lines for each payment
        assertEquals(4, file.toFile().readLines().size)

        val ratePolicy = SpendPolicy.fromJson(
            """{"version":1,"networks":["eip155:84532"],"limits":[{"network":"eip155:84532","asset":"*",
            "maxPerRequest":"10000"}],"maxPaymentsPerMinute":2}""",
        )
        val sameLedger = client(ratePolicy, reopened)
        val rate = assertFailsWith<PaymentDenied> { get(http(sameLedger), url) }
        assertEquals(Reason.RATE_LIMITED, rate.entries.single().reason)
    }

    @Test
    fun `a transport error after paying marks the receipt failed`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept()))
        val c = client()
        val breakPaid = Interceptor { chain ->
            if (chain.request().header("PAYMENT-SIGNATURE") != null) throw IOException("connection reset")
            chain.proceed(chain.request())
        }
        assertFailsWith<IOException> { get(http(c, breakPaid), serve(mock)) }
        assertEquals(ReceiptStatus.FAILED, c.ledger.receipts().single().status)
    }

    @Test
    fun `server error and missing settlement header`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept()))
        val url = serve(mock)
        val c = client()
        mock.mode = MockX402Server.Mode.SERVER_ERROR
        get(http(c), url).use { assertEquals(500, it.code) }
        mock.mode = MockX402Server.Mode.NO_SETTLEMENT_HEADER
        get(http(c), url).use { assertEquals(200, it.code) }
        assertEquals(listOf(ReceiptStatus.FAILED, ReceiptStatus.PENDING), c.ledger.receipts().map { it.status })
        assertNull(c.ledger.receipts()[1].transaction)
    }

    @Test
    fun `non-x402 402 and already-paid requests pass through`() {
        val server = MockWebServer()
        server.enqueue(MockResponse.Builder().code(402).body("pay me in cash").build())
        server.enqueue(MockResponse.Builder().code(402).body("{}").build())
        server.start()
        servers += server
        val c = client()
        get(http(c), server.url("/")).use {
            assertEquals(402, it.code)
            assertEquals("pay me in cash", it.body.string())
        }
        val preset = Request.Builder().url(server.url("/")).header("PAYMENT-SIGNATURE", "abc").build()
        http(c).newCall(preset).execute().use { assertEquals(402, it.code) }
        assertEquals(2, server.requestCount)
        assertTrue(c.ledger.receipts().isEmpty())
    }

    @Test
    fun `a malformed PAYMENT-REQUIRED is an error`() {
        val server = MockWebServer()
        server.enqueue(MockResponse.Builder().code(402).addHeader("PAYMENT-REQUIRED", "not base64 json").body("{}").build())
        server.start()
        servers += server
        val c = client()
        assertFailsWith<X402ProtocolException> { get(http(c), server.url("/")) }
        assertEquals(0, evm.calls.get())
        assertTrue(c.ledger.receipts().isEmpty())
    }
}
