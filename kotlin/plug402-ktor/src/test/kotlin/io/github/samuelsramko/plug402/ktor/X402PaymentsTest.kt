package io.github.samuelsramko.plug402.ktor

import io.github.samuelsramko.plug402.ApprovalRequest
import io.github.samuelsramko.plug402.ApprovedBy
import io.github.samuelsramko.plug402.EvmTypedDataSigner
import io.github.samuelsramko.plug402.PaymentDenied
import io.github.samuelsramko.plug402.PaymentRejected
import io.github.samuelsramko.plug402.Reason
import io.github.samuelsramko.plug402.ReceiptStatus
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
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Test
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class X402PaymentsTest {
    private class CountingEvm(private val inner: EvmTypedDataSigner) : EvmTypedDataSigner by inner {
        val calls = AtomicInteger()
        override fun signTypedData(typedData: Eip712TypedData): String = inner.signTypedData(typedData).also { calls.incrementAndGet() }
    }

    private val evm = CountingEvm(Web3jEvmSigner.fromPrivateKey(TestKeys.EVM_PRIVATE_KEY))
    private val rpc = FixedSolanaRpc()
    private val url = "https://api.example.com/premium/report?secret=hunter2"

    private fun client(approve: ((ApprovalRequest) -> Boolean)? = null): X402Client = x402Client(TestPolicies.testnets) {
        evmSigner(evm)
        solanaSigner(Sol4kSolanaSigner(TestKeys.solanaKeypair(1)))
        solanaRpc(rpc)
        approval(approve)
    }

    private fun http(c: X402Client, mock: MockX402Server, failPaid: Boolean = false): HttpClient {
        val engine = MockEngine { request ->
            if (failPaid && request.headers["PAYMENT-SIGNATURE"] != null) throw IOException("connection reset")
            val r = mock.handle { request.headers[it] }
            respond(
                content = r.body,
                status = HttpStatusCode.fromValue(r.status),
                headers = headersOf(*r.headers.map { it.key to listOf(it.value) }.toTypedArray()),
            )
        }
        return HttpClient(engine) { install(X402Payments) { client = c } }
    }

    @Test
    fun `v2 EVM - paid retry returns 200 and the signature recovers to the payer`() = runBlocking {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept()))
        val c = client()
        val r = http(c, mock).get(url)
        assertEquals(200, r.status.value)
        assertEquals("""{"data":"premium"}""", r.bodyAsText())
        assertEquals(TestKeys.EVM_ADDRESS, mock.verified.single().payer)
        val receipt = c.ledger.receipts().single()
        assertEquals(ReceiptStatus.SETTLED, receipt.status)
        assertEquals("https://api.example.com", receipt.origin)
        assertTrue("hunter2" !in receipt.toJson() && "/premium" !in receipt.toJson())
    }

    @Test
    fun `v2 Solana and a POST body sent twice`() = runBlocking {
        val mock = MockX402Server(2, listOf(MockX402Server.svmAccept()))
        val c = client()
        val r = http(c, mock).post(url) { setBody("""{"query":"latest"}""") }
        assertEquals(200, r.status.value)
        assertEquals(TestKeys.SOLANA_PAYER, mock.verified.single().payer)
        assertEquals(ReceiptStatus.SETTLED, c.ledger.receipts().single().status)
    }

    @Test
    fun `v1 EVM and v1 Solana`() = runBlocking {
        val c = client()
        val evmMock = MockX402Server(1, listOf(MockX402Server.evmAccept(v1 = true)))
        assertEquals(200, http(c, evmMock).get(url).status.value)
        assertEquals(TestKeys.EVM_ADDRESS, evmMock.verified.single().payer)
        val svmMock = MockX402Server(1, listOf(MockX402Server.svmAccept(v1 = true)))
        assertEquals(200, http(c, svmMock).get(url).status.value)
        assertEquals(TestKeys.SOLANA_PAYER, svmMock.verified.single().payer)
        assertEquals(listOf(1, 1), c.ledger.receipts().map { it.x402Version })
        assertEquals(listOf(ReceiptStatus.SETTLED, ReceiptStatus.SETTLED), c.ledger.receipts().map { it.status })
    }

    @Test
    fun `a second 402 is an error and is never paid again`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept())).apply { mode = MockX402Server.Mode.REJECT_PAID }
        val c = client()
        val e = assertFailsWith<PaymentRejected> { runBlocking { http(c, mock).get(url) } }
        assertEquals("insufficient_funds", e.serverError)
        assertEquals(1, mock.paidRequests.get())
        assertEquals(ReceiptStatus.FAILED, c.ledger.receipts().single().status)
    }

    @Test
    fun `a denial never calls the signer`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept(amount = "100001")))
        val e = assertFailsWith<PaymentDenied> { runBlocking { http(client(), mock).get(url) } }
        assertEquals(Reason.OVER_PER_REQUEST, e.entries.single().reason)
        assertEquals(0, evm.calls.get())
        assertEquals(0, mock.paidRequests.get())
    }

    @Test
    fun `ask goes to the approval callback`() = runBlocking {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept(amount = "60000")))
        val asked = mutableListOf<ApprovalRequest>()
        val c = client(approve = { asked += it; true })
        assertEquals(200, http(c, mock).get(url).status.value)
        assertEquals("https://api.example.com", asked.single().origin)
        assertEquals(ApprovedBy.HUMAN, c.ledger.receipts().single().approvedBy)
    }

    @Test
    fun `a transport error after paying marks the receipt failed`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept()))
        val c = client()
        assertFailsWith<IOException> { runBlocking { http(c, mock, failPaid = true).get(url) } }
        assertEquals(ReceiptStatus.FAILED, c.ledger.receipts().single().status)
    }

    @Test
    fun `non-x402 402 and already-paid requests pass through`() = runBlocking {
        var calls = 0
        val engine = MockEngine {
            calls++
            respond("pay me in cash", HttpStatusCode.PaymentRequired)
        }
        val c = client()
        val http = HttpClient(engine) { install(X402Payments) { client = c } }
        val r = http.get(url)
        assertEquals(402, r.status.value)
        assertEquals("pay me in cash", r.bodyAsText())
        assertEquals(402, http.get(url) { header("X-PAYMENT", "abc") }.status.value)
        assertEquals(2, calls)
        assertTrue(c.ledger.receipts().isEmpty())
    }

    @Test
    fun `a malformed PAYMENT-REQUIRED is an error`() {
        val engine = MockEngine { respond("{}", HttpStatusCode.PaymentRequired, headersOf("PAYMENT-REQUIRED", "not base64 json")) }
        val c = client()
        val http = HttpClient(engine) { install(X402Payments) { client = c } }
        assertFailsWith<X402ProtocolException> { runBlocking { http.get(url) } }
        assertEquals(0, evm.calls.get())
        assertTrue(c.ledger.receipts().isEmpty())
    }

    @Test
    fun `plain http to a remote host is refused`() {
        val mock = MockX402Server(2, listOf(MockX402Server.evmAccept()))
        val e = assertFailsWith<PaymentDenied> { runBlocking { http(client(), mock).get("http://api.example.com/premium") } }
        assertEquals(Reason.INSECURE_ORIGIN, e.entries.single().reason)
        assertEquals(0, evm.calls.get())
        assertEquals(0, mock.paidRequests.get())
    }
}
