package io.github.samuelsramko.plug402

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import java.math.BigInteger
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

/** spec/vectors/policy.json: every case, in every language. */
class PolicyVectorsTest {
    @TestFactory
    fun `policy decision vectors`(): List<DynamicTest> {
        val doc = assertNotNull(SpecFiles.vector("policy.json"), "spec/vectors/policy.json is missing").jsonObject
        assertEquals(1, doc["version"]!!.jsonPrimitive.int)
        val cases = doc["cases"]!!.jsonArray
        check(cases.isNotEmpty())
        return cases.map { el ->
            val case = el.jsonObject
            DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) {
                val policy = SpendPolicy.fromJson(case["policy"]!!)
                val version = case["x402Version"]!!.jsonPrimitive.int
                val requirement = PaymentRequirements(case["requirement"]!!.jsonObject, version)
                val state = case["state"]!!.jsonObject
                val spendState = SpendState(
                    BigInteger(state["spentToday"]!!.jsonPrimitive.content),
                    state["paymentsLastMinute"]!!.jsonPrimitive.int,
                )
                val expected = case["expected"] as JsonObject
                val got = policy.decide(requirement, spendState)
                assertEquals(expected["decision"]!!.jsonPrimitive.content, got.decision.code, "decision")
                assertEquals(expected["reason"]!!.jsonPrimitive.content, got.reason.code, "reason")
                assertEquals(expected["rule"]!!.jsonPrimitive.contentOrNull, got.ruleRef, "rule")
            }
        }
    }
}
