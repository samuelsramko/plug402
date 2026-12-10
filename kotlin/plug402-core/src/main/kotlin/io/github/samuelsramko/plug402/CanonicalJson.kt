package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.internal.Hex
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.security.MessageDigest

/**
 * Canonical JSON (RFC 8785, the JSON Canonicalization Scheme) and the policy hash it feeds
 * (spec 4.1).
 *
 * Numbers: only the integers a valid policy can hold are supported. A number whose value, read as
 * an IEEE-754 double, is an integer of magnitude at most 2^53 - 1 is written as plain digits
 * (`1.0` becomes `1`); any other number, and a string with a lone surrogate, throw
 * [IllegalArgumentException].
 */
public object CanonicalJson {
    /** The largest integer every language reads exactly from JSON (2^53 - 1). */
    public const val MAX_SAFE_INTEGER: Long = 9007199254740991L

    private val NUMBER = Regex("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?$")

    /**
     * The RFC 8785 form of [element]: no whitespace, object members sorted by the UTF-16 code
     * units of their names, strings escaping only `"`, `\` and U+0000 to U+001F.
     */
    @JvmStatic
    public fun canonicalize(element: JsonElement): String = StringBuilder().also { write(it, element) }.toString()

    /** [element] without object members whose value is `null` (spec 4.1 step 2). */
    @JvmStatic
    public fun dropNulls(element: JsonElement): JsonElement = when (element) {
        is JsonObject -> JsonObject(element.filterValues { it !is JsonNull }.mapValues { dropNulls(it.value) })
        is JsonArray -> JsonArray(element.map { dropNulls(it) })
        else -> element
    }

    /**
     * `"sha256:"` and the lowercase hex SHA-256 of the canonical JSON of [document] with every
     * `null` member dropped: the policy hash of spec 4.1.
     */
    @JvmStatic
    public fun documentHash(document: JsonElement): String {
        val canonical = canonicalize(dropNulls(document))
        val digest = MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray(Charsets.UTF_8))
        return "sha256:" + Hex.encode(digest)
    }

    private fun write(out: StringBuilder, element: JsonElement) {
        when (element) {
            is JsonNull -> out.append("null")
            is JsonObject -> {
                out.append('{')
                // String.compareTo compares UTF-16 code units, as RFC 8785 section 3.2.3 requires.
                element.entries.sortedWith(compareBy { it.key }).forEachIndexed { i, (name, value) ->
                    if (i > 0) out.append(',')
                    writeString(out, name)
                    out.append(':')
                    write(out, value)
                }
                out.append('}')
            }
            is JsonArray -> {
                out.append('[')
                element.forEachIndexed { i, item ->
                    if (i > 0) out.append(',')
                    write(out, item)
                }
                out.append(']')
            }
            is JsonPrimitive -> when {
                element.isString -> writeString(out, element.content)
                element.content == "true" || element.content == "false" -> out.append(element.content)
                else -> writeNumber(out, element.content)
            }
        }
    }

    private fun writeNumber(out: StringBuilder, literal: String) {
        require(NUMBER.matches(literal)) { "not a JSON number: $literal" }
        val value = literal.toDouble()
        require(!value.isNaN() && !value.isInfinite() && value == Math.floor(value) && Math.abs(value) <= MAX_SAFE_INTEGER.toDouble()) {
            "only integers of magnitude at most 2^53 - 1 can be canonicalised, not $literal"
        }
        out.append(value.toLong()) // exact here; -0.0 becomes 0
    }

    private fun writeString(out: StringBuilder, s: String) {
        out.append('"')
        var i = 0
        while (i < s.length) {
            val c = s[i]
            val code = c.code
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                code == 0x08 -> out.append("\\b")
                code == 0x0C -> out.append("\\f")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                code < 0x20 -> out.append("\\u").append(Integer.toHexString(code).padStart(4, '0'))
                Character.isHighSurrogate(c) -> {
                    require(i + 1 < s.length && Character.isLowSurrogate(s[i + 1])) {
                        "a string with a lone surrogate cannot be canonicalised"
                    }
                    out.append(c).append(s[i + 1])
                    i++
                }
                Character.isLowSurrogate(c) -> throw IllegalArgumentException("a string with a lone surrogate cannot be canonicalised")
                else -> out.append(c)
            }
            i++
        }
        out.append('"')
    }
}
