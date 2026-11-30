package io.github.samuelsramko.plug402.internal

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.math.BigInteger

internal object Hex {
    private val DIGITS = "0123456789abcdef".toCharArray()

    fun encode(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xff
            out[2 * i] = DIGITS[v ushr 4]
            out[2 * i + 1] = DIGITS[v and 0x0f]
        }
        return String(out)
    }

    /** Decodes hex with or without a 0x prefix. */
    fun decode(hex: String): ByteArray {
        val s = if (hex.startsWith("0x") || hex.startsWith("0X")) hex.substring(2) else hex
        require(s.length % 2 == 0) { "hex string has an odd length" }
        val out = ByteArray(s.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(s[2 * i], 16)
            val lo = Character.digit(s[2 * i + 1], 16)
            require(hi >= 0 && lo >= 0) { "not a hex string" }
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }
}

/** One Json configuration for everything plug402 reads and writes. */
internal val PlugJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = true
}

/** The value of [key] if it is a JSON string, else null. */
internal fun JsonObject.string(key: String): String? {
    val v = this[key] as? JsonPrimitive ?: return null
    return if (v.isString) v.content else null
}

/** The value of [key] if it is a non-negative JSON integer that fits a Long, else null. */
internal fun JsonObject.nonNegativeLong(key: String): Long? {
    val v = this[key] as? JsonPrimitive ?: return null
    if (v.isString || v is JsonNull) return null
    val n = v.longOrNull ?: return null
    return if (n >= 0) n else null
}

internal fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

internal fun JsonObject.array(key: String): JsonArray? = this[key] as? JsonArray

internal fun JsonElement?.isAbsentOrNull(): Boolean = this == null || this is JsonNull

private val AMOUNT = Regex("^(0|[1-9][0-9]*)$")

/** Amounts are decimal strings of non-negative integers without leading zeros (spec 3). */
internal fun parseAmount(s: String?): BigInteger? = if (s != null && AMOUNT.matches(s)) BigInteger(s) else null

internal fun ByteArray.u32le(offset: Int, value: Long) {
    for (i in 0 until 4) this[offset + i] = ((value ushr (8 * i)) and 0xff).toByte()
}

internal fun ByteArray.u64le(offset: Int, value: BigInteger) {
    require(value.signum() >= 0 && value.bitLength() <= 64) { "value does not fit a u64" }
    val bytes = value.toByteArray() // big-endian, maybe with a leading 0
    for (i in 0 until 8) {
        val src = bytes.size - 1 - i
        this[offset + i] = if (src >= 0) bytes[src] else 0
    }
}
