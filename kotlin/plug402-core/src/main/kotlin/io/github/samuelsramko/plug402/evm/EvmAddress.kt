package io.github.samuelsramko.plug402.evm

import io.github.samuelsramko.plug402.internal.Hex

/** EVM address helpers. */
public object EvmAddress {
    private val ADDRESS = Regex("^0x[0-9a-fA-F]{40}$")

    /** True for `0x` followed by 40 hex digits (any case). */
    @JvmStatic
    public fun isValid(address: String): Boolean = ADDRESS.matches(address)

    /** The EIP-55 mixed-case checksum form of [address]. */
    @JvmStatic
    public fun toChecksum(address: String): String {
        require(isValid(address)) { "not an EVM address" }
        val lower = address.substring(2).lowercase()
        val hash = Hex.encode(Keccak256.hash(lower.toByteArray(Charsets.US_ASCII)))
        val sb = StringBuilder("0x")
        for (i in lower.indices) {
            val ch = lower[i]
            sb.append(if (ch.isLetter() && Character.digit(hash[i], 16) >= 8) ch.uppercaseChar() else ch)
        }
        return sb.toString()
    }
}
