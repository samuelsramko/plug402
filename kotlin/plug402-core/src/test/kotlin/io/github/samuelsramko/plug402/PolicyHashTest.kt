package io.github.samuelsramko.plug402

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import java.math.BigInteger
import java.nio.file.Files
import java.security.MessageDigest
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** spec/vectors/policy-hash.json: the policy hash (spec 4.1), in every language. */
class PolicyHashTest {
    private val doc = assertNotNull(SpecFiles.vector("policy-hash.json"), "spec/vectors/policy-hash.json is missing").jsonObject

    private fun cases(key: String) = doc[key]!!.jsonArray.map { it.jsonObject }

    private fun sha256(text: String): String =
        "sha256:" + MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    @TestFactory
    fun `policy hash vectors`(): List<DynamicTest> = cases("policies").map { case ->
        DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) {
            val text = case["json"]!!.jsonPrimitive.content
            val want = case["policyHash"]!!.jsonPrimitive.content
            val parsed = Json.parseToJsonElement(text)
            assertEquals(case["canonical"]!!.jsonPrimitive.content, CanonicalJson.canonicalize(CanonicalJson.dropNulls(parsed)))
            assertEquals(want, sha256(case["canonical"]!!.jsonPrimitive.content))
            assertEquals(want, CanonicalJson.documentHash(parsed))
            // Through every loader: JSON text, a parsed element, a file.
            assertEquals(want, SpendPolicy.fromJson(text).policyHash, "fromJson(String)")
            assertEquals(want, SpendPolicy.fromJson(parsed).policyHash, "fromJson(JsonElement)")
            val file = Files.createTempFile("plug402-policy", ".json")
            try {
                Files.write(file, text.toByteArray(Charsets.UTF_8))
                assertEquals(want, SpendPolicy.fromFile(file).policyHash, "fromFile")
            } finally {
                Files.delete(file)
            }
        }
    }

    @TestFactory
    fun `JCS vectors`(): List<DynamicTest> = cases("jcs").map { case ->
        DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) {
            val parsed = Json.parseToJsonElement(case["json"]!!.jsonPrimitive.content)
            assertEquals(case["canonical"]!!.jsonPrimitive.content, CanonicalJson.canonicalize(parsed))
        }
    }

    @TestFactory
    fun `JCS rejects`(): List<DynamicTest> = cases("jcsRejects").map { case ->
        DynamicTest.dynamicTest(case["name"]!!.jsonPrimitive.content) {
            // The parser refuses it, or the canonicalisation does.
            val refused = try {
                CanonicalJson.canonicalize(Json.parseToJsonElement(case["json"]!!.jsonPrimitive.content))
                false
            } catch (e: IllegalArgumentException) {
                true // SerializationException is an IllegalArgumentException too
            }
            assertTrue(refused)
        }
    }

    @Test
    fun `a policy built in code is hashed as the document it writes`() {
        val section3 = cases("policies")[0]
        val loaded = SpendPolicy.fromJson(section3["json"]!!.jsonPrimitive.content)
        val built = SpendPolicy(
            networks = loaded.networks,
            limits = listOf(LimitRule("eip155:84532", loaded.limits[0].asset, BigInteger("100000"), BigInteger("1000000"), BigInteger("50000"))),
            maxPaymentsPerMinute = 30,
        )
        val document = built.toDocument()
        assertEquals(document, SpendPolicy.fromJson(document).toDocument())
        assertEquals(SpendPolicy.fromJson(document).policyHash, built.policyHash)
        // The built document spells out the defaults (schemes, allowHttp), so it is a different document.
        assertNotEquals(loaded.policyHash, built.policyHash)
        val withDefaults = JsonObject(
            Json.parseToJsonElement(section3["json"]!!.jsonPrimitive.content).jsonObject + ("allowHttp" to Json.parseToJsonElement("false")),
        )
        assertEquals(SpendPolicy.fromJson(withDefaults).policyHash, built.policyHash)
    }

    @Test
    fun `a policy that cannot be hashed does not load`() {
        val lone = Char(0xD800)
        assertFailsWith<InvalidPolicyException> {
            SpendPolicy.fromJson(JsonObject(mapOf(
                "version" to Json.parseToJsonElement("1"),
                "networks" to kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive("eip155:1$lone"))),
                "limits" to kotlinx.serialization.json.JsonArray(emptyList()),
            )))
        }
    }
}
