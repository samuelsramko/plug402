package io.github.samuelsramko.plug402

import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.math.BigInteger
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class PolicyParsingTest {
    private val valid = """
        {
          "version": 1,
          "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
          "schemes": ["exact"],
          "payTo": null,
          "limits": [
            { "network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              "maxPerRequest": "100000", "maxPerDay": "1000000", "askAbove": "50000" },
            { "network": "solana:*", "asset": "*", "maxPerRequest": "0" }
          ],
          "maxPaymentsPerMinute": 30
        }
    """.trimIndent()

    @Test
    fun `parses the README example`() {
        val p = SpendPolicy.fromJson(valid)
        assertEquals(listOf("exact"), p.schemes)
        assertNull(p.payTo)
        assertEquals(30, p.maxPaymentsPerMinute)
        assertEquals(BigInteger("50000"), p.limits[0].askAbove)
        assertEquals(BigInteger.ZERO, p.limits[1].maxPerRequest)
    }

    @Test
    fun `reads a policy file`(@TempDir dir: Path) {
        val f = dir.resolve("policy.json")
        Files.write(f, valid.toByteArray())
        assertEquals(2, SpendPolicy.fromFile(f).limits.size)
    }

    @Test
    fun `defaults schemes to exact`() {
        val p = SpendPolicy.fromJson("""{"version":1,"networks":["eip155:1"],"limits":[]}""")
        assertEquals(listOf("exact"), p.schemes)
        assertEquals(false, p.allowHttp)
    }

    @Test
    fun `allowHttp is an optional boolean`() {
        assertEquals(true, SpendPolicy.fromJson("""{"version":1,"networks":[],"limits":[],"allowHttp":true}""").allowHttp)
        assertEquals(false, SpendPolicy.fromJson("""{"version":1,"networks":[],"limits":[],"allowHttp":false}""").allowHttp)
        for (v in listOf("\"true\"", "1", "null", "[]")) {
            assertFailsWith<InvalidPolicyException>(v) { SpendPolicy.fromJson("""{"version":1,"networks":[],"limits":[],"allowHttp":$v}""") }
        }
    }

    @Test
    fun `rejects documents that do not match the schema`() {
        val bad = listOf(
            """[]""",
            """{"version":2,"networks":[],"limits":[]}""",
            """{"version":"1","networks":[],"limits":[]}""",
            """{"networks":[],"limits":[]}""",
            """{"version":1,"limits":[]}""",
            """{"version":1,"networks":[]}""",
            """{"version":1,"networks":[],"limits":[],"extra":true}""",
            """{"version":1,"networks":["ab"],"limits":[]}""",
            """{"version":1,"networks":["eip155:1","eip155:1"],"limits":[]}""",
            """{"version":1,"networks":[],"limits":[],"maxPaymentsPerMinute":0}""",
            """{"version":1,"networks":[],"limits":[],"maxPaymentsPerMinute":1.5}""",
            """{"version":1,"networks":[],"limits":[],"payTo":"0xabc"}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"*"}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"*","maxPerRequest":"01"}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"*","maxPerRequest":"1e5"}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"*","maxPerRequest":100}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"*","maxPerRequest":"-1"}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"EIP155:1","asset":"*","maxPerRequest":"1"}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"","maxPerRequest":"1"}]}""",
            """{"version":1,"networks":[],"limits":[{"network":"eip155:1","asset":"*","maxPerRequest":"1","x":1}]}""",
            """not json""",
        )
        for (doc in bad) {
            assertFailsWith<InvalidPolicyException>(doc) { SpendPolicy.fromJson(doc) }
        }
    }

    @Test
    fun `limit network wildcards`() {
        val any = LimitRule("*", "*", BigInteger.ONE)
        val evm = LimitRule("eip155:*", "*", BigInteger.ONE)
        val exact = LimitRule("eip155:8453", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", BigInteger.ONE)
        assert(any.matches("solana:abc", "x"))
        assert(evm.matches("eip155:1", "x"))
        assert(!evm.matches("solana:abc", "x"))
        assert(exact.matches("eip155:8453", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"))
        assert(!exact.matches("eip155:84532", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"))
    }
}
