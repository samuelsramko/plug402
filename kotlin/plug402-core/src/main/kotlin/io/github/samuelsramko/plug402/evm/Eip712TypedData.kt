package io.github.samuelsramko.plug402.evm

import io.github.samuelsramko.plug402.internal.Hex
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.io.ByteArrayOutputStream
import java.math.BigInteger

/** One member of an EIP-712 struct type. */
public data class Eip712Field(val name: String, val type: String)

/**
 * EIP-712 typed data: the structured form, its `eth_signTypedData_v4` JSON ([toJson]) and its
 * digest ([hash]). Values in [domain] and [message] are JSON: numbers as JSON numbers or decimal
 * (or `0x` hex) strings, addresses and `bytesN` as `0x` hex strings.
 */
public class Eip712TypedData(
    /** Struct types by name, including `EIP712Domain`. */
    public val types: Map<String, List<Eip712Field>>,
    public val primaryType: String,
    public val domain: JsonObject,
    public val message: JsonObject,
) {
    init {
        require(DOMAIN in types) { "types must include $DOMAIN" }
        require(primaryType in types) { "primaryType $primaryType is not in types" }
    }

    /** The typed data as an `eth_signTypedData_v4` JSON object. */
    public fun toJsonElement(): JsonObject = buildJsonObject {
        putJsonObject("types") {
            for ((name, fields) in types) {
                putJsonArray(name) {
                    for (f in fields) addJsonObject {
                        put("name", f.name)
                        put("type", f.type)
                    }
                }
            }
        }
        put("primaryType", primaryType)
        put("domain", domain)
        put("message", message)
    }

    /** The typed data as an `eth_signTypedData_v4` JSON string. */
    public fun toJson(): String = toJsonElement().toString()

    /** `hashStruct(EIP712Domain, domain)`. */
    public fun domainSeparator(): ByteArray = hashStruct(DOMAIN, domain)

    /** The digest to sign: `keccak256(0x19 0x01 || domainSeparator || hashStruct(message))`. */
    public fun hash(): ByteArray {
        val out = ByteArrayOutputStream(66)
        out.write(0x19)
        out.write(0x01)
        out.write(domainSeparator())
        out.write(hashStruct(primaryType, message))
        return Keccak256.hash(out.toByteArray())
    }

    /** `encodeType` of EIP-712: the primary type, then its referenced struct types sorted by name. */
    public fun encodeType(type: String): String {
        val deps = LinkedHashSet<String>()
        collectDependencies(type, deps)
        deps.remove(type)
        return (listOf(type) + deps.sorted()).joinToString("") { name ->
            name + "(" + types.getValue(name).joinToString(",") { "${it.type} ${it.name}" } + ")"
        }
    }

    /** `hashStruct` of EIP-712. */
    public fun hashStruct(type: String, data: JsonObject): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(Keccak256.hash(encodeType(type).toByteArray(Charsets.UTF_8)))
        for (field in types[type] ?: throw IllegalArgumentException("unknown EIP-712 type $type")) {
            val value = data[field.name] ?: throw IllegalArgumentException("missing value for $type.${field.name}")
            out.write(encodeValue(field.type, value))
        }
        return Keccak256.hash(out.toByteArray())
    }

    private fun collectDependencies(type: String, found: MutableSet<String>) {
        val base = type.substringBefore('[')
        if (base in found || base !in types) return
        found.add(base)
        for (f in types.getValue(base)) collectDependencies(f.type, found)
    }

    private fun encodeValue(type: String, value: JsonElement): ByteArray {
        if (type.endsWith("]")) {
            val inner = type.substring(0, type.lastIndexOf('['))
            val arr = value as? JsonArray ?: throw IllegalArgumentException("$type value is not an array")
            val out = ByteArrayOutputStream()
            for (item in arr) out.write(encodeValue(inner, item))
            return Keccak256.hash(out.toByteArray())
        }
        if (type in types) {
            return hashStruct(type, value as? JsonObject ?: throw IllegalArgumentException("$type value is not an object"))
        }
        val p = value as? JsonPrimitive ?: throw IllegalArgumentException("$type value is not a primitive")
        return when {
            type == "string" -> Keccak256.hash(p.content.toByteArray(Charsets.UTF_8))
            type == "bytes" -> Keccak256.hash(Hex.decode(p.content))
            type == "bool" -> word(if (p.booleanOrNull ?: p.content.toBooleanStrict()) BigInteger.ONE else BigInteger.ZERO)
            type == "address" -> {
                require(EvmAddress.isValid(p.content)) { "invalid address" }
                word(BigInteger(p.content.substring(2), 16))
            }
            type.startsWith("bytes") -> {
                val n = type.removePrefix("bytes").toInt()
                val bytes = Hex.decode(p.content)
                require(n in 1..32 && bytes.size == n) { "$type value has ${bytes.size} bytes" }
                bytes.copyOf(32)
            }
            type.startsWith("uint") -> {
                val bits = type.removePrefix("uint").ifEmpty { "256" }.toInt()
                val v = number(p)
                require(v.signum() >= 0 && v.bitLength() <= bits) { "$type value out of range" }
                word(v)
            }
            type.startsWith("int") -> {
                val bits = type.removePrefix("int").ifEmpty { "256" }.toInt()
                val v = number(p)
                require(v.bitLength() < bits) { "$type value out of range" }
                word(if (v.signum() < 0) v.add(BigInteger.ONE.shiftLeft(256)) else v)
            }
            else -> throw IllegalArgumentException("unsupported EIP-712 type $type")
        }
    }

    private fun number(p: JsonPrimitive): BigInteger {
        val s = p.content
        return if (s.startsWith("0x") || s.startsWith("0X")) BigInteger(s.substring(2), 16) else BigInteger(s)
    }

    private fun word(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        val out = ByteArray(32)
        val len = minOf(raw.size, 32)
        System.arraycopy(raw, raw.size - len, out, 32 - len, len)
        return out
    }

    override fun toString(): String = "Eip712TypedData(primaryType=$primaryType)"

    public companion object {
        public const val DOMAIN: String = "EIP712Domain"
    }
}
