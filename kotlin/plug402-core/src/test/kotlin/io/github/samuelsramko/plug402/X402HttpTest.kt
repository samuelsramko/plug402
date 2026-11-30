package io.github.samuelsramko.plug402

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class X402HttpTest {
    // The PAYMENT-REQUIRED example from specs/transports-v2/http.md.
    private val specHeader =
        "eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQQVlNRU5ULVNJR05BVFVSRSBoZWFkZXIgaXMgcmVxdWlyZWQiLCJyZXNvdXJjZSI6eyJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLmNvbS9wcmVtaXVtLWRhdGEiLCJkZXNjcmlwdGlvbiI6IkFjY2VzcyB0byBwcmVtaXVtIG1hcmtldCBkYXRhIiwibWltZVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzMiIsImFtb3VudCI6IjEwMDAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiJ9fV19"

    @Test
    fun `reads the v2 header example from the official transport spec`() {
        val pr = X402Http.parsePaymentRequired({ if (it == X402Http.PAYMENT_REQUIRED) specHeader else null }, { error("body not needed") })
        assertEquals(2, pr.x402Version)
        assertEquals("PAYMENT-SIGNATURE header is required", pr.error)
        val r = pr.requirements.single()
        assertEquals("exact", r.scheme)
        assertEquals("eip155:84532", r.network)
        assertEquals("10000", r.amountString)
        assertEquals("0x209693Bc6afc0C5328bA36FaF03C514EF312287C", r.payTo)
        assertEquals(60L, r.maxTimeoutSeconds)
        assertEquals("https://api.example.com/premium-data", pr.resource!!.jsonObject["url"]!!.jsonPrimitive.content)
    }

    @Test
    fun `reads a v1 body and maps its fields`() {
        val body = """{"x402Version":1,"error":"Payment required","accepts":[{"scheme":"exact","network":"base-sepolia",
            "maxAmountRequired":"10000","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","payTo":"0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
            "resource":"https://api.example.com/premium-data","description":"","mimeType":"application/json","outputSchema":null,
            "maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2"}}, 7]}"""
        val pr = X402Http.parsePaymentRequired({ null }, { body })
        assertEquals(1, pr.x402Version)
        val r = pr.requirements[0]
        assertEquals("eip155:84532", r.network)
        assertEquals("base-sepolia", r.rawNetwork)
        assertEquals("10000", r.amountString)
        // a non-object entry keeps its index and is invalid
        assertEquals(false, pr.requirements[1].isWellFormed)
    }

    @Test
    fun `rejects 402s that are not x402`() {
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequired({ null }, { null }) }
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequired({ null }, { "<html>pay</html>" }) }
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequired({ null }, { """{"x402Version":2,"accepts":[]}""" }) }
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequired({ "%%%" }, { null }) }
        val v1InHeader = X402Http.encodeHeader(Json.parseToJsonElement("""{"x402Version":1,"accepts":[]}"""))
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequired({ v1InHeader }, { null }) }
    }

    @Test
    fun `no x402 data is null, a malformed PAYMENT-REQUIRED is an error`() {
        assertNull(X402Http.parsePaymentRequiredOrNull({ null }, { null }))
        assertNull(X402Http.parsePaymentRequiredOrNull({ null }, { "<html>pay</html>" }))
        assertNull(X402Http.parsePaymentRequiredOrNull({ null }, { """{"error":"pay"}""" }))
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequiredOrNull({ "%%%" }, { null }) }
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequiredOrNull({ "e30=" }, { null }) } // {}
        assertFailsWith<X402ProtocolException> { X402Http.parsePaymentRequiredOrNull({ null }, { """{"x402Version":1}""" }) }
    }

    @Test
    fun `insecure origins`() {
        assertTrue(X402Http.isInsecureOrigin("http://api.example.com/x"))
        assertTrue(X402Http.isInsecureOrigin("http://127.0.0.2/x"))
        assertFalse(X402Http.isInsecureOrigin("https://api.example.com/x"))
        assertFalse(X402Http.isInsecureOrigin("http://LOCALHOST:8080/x"))
        assertFalse(X402Http.isInsecureOrigin("http://127.0.0.1/x"))
        assertFalse(X402Http.isInsecureOrigin("http://[::1]:8080/x"))
    }

    @Test
    fun `header codec round-trips UTF-8 JSON`() {
        val json = Json.parseToJsonElement("""{"error":"zaplaťte ✓","x":[1,2]}""")
        val encoded = X402Http.encodeHeader(json)
        assertEquals(json, X402Http.decodeHeader(encoded))
        assertEquals(json, X402Http.decodeHeader(encoded.trimEnd('=')))
    }

    @Test
    fun `settlement response from either header`() {
        val ok = X402Http.encodeHeader(Json.parseToJsonElement("""{"success":true,"transaction":"0x12","network":"eip155:84532","payer":"0xab"}"""))
        val s = X402Http.parseSettleResponse { if (it == X402Http.X_PAYMENT_RESPONSE) ok else null }!!
        assertEquals(true, s.success)
        assertEquals("0x12", s.transaction)
        assertNull(X402Http.parseSettleResponse { null })
        assertNull(X402Http.parseSettleResponse { "bm90IGpzb24=" })
    }

    @Test
    fun `origin keeps scheme, host and port only`() {
        assertEquals("https://api.example.com", X402Http.origin("https://API.Example.com/premium?key=secret#x"))
        assertEquals("https://api.example.com", X402Http.origin("https://user:pw@api.example.com:443/a"))
        assertEquals("http://127.0.0.1:8080", X402Http.origin("http://127.0.0.1:8080/paid/thing?q=1"))
        assertEquals("http://[::1]:8080", X402Http.origin("http://[::1]:8080/x"))
        assertEquals("http://localhost", X402Http.origin("http://localhost:80/"))
    }
}
