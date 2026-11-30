package io.github.samuelsramko.plug402.svm

/** Base58 with the Bitcoin/Solana alphabet. */
public object Base58 {
    private const val ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    private val INDEX = IntArray(128) { -1 }.also { idx -> ALPHABET.forEachIndexed { i, c -> idx[c.code] = i } }

    @JvmStatic
    public fun encode(input: ByteArray): String {
        if (input.isEmpty()) return ""
        var zeros = 0
        while (zeros < input.size && input[zeros].toInt() == 0) zeros++
        val digits = input.copyOf()
        val out = CharArray(input.size * 2)
        var outStart = out.size
        var start = zeros
        while (start < digits.size) {
            out[--outStart] = ALPHABET[divmod(digits, start, 256, 58)]
            if (digits[start].toInt() == 0) start++
        }
        while (outStart < out.size && out[outStart] == ALPHABET[0]) outStart++
        repeat(zeros) { out[--outStart] = ALPHABET[0] }
        return String(out, outStart, out.size - outStart)
    }

    @JvmStatic
    public fun decode(input: String): ByteArray {
        if (input.isEmpty()) return ByteArray(0)
        val input58 = ByteArray(input.length)
        for (i in input.indices) {
            val c = input[i]
            val digit = if (c.code < 128) INDEX[c.code] else -1
            require(digit >= 0) { "invalid base58 character" }
            input58[i] = digit.toByte()
        }
        var zeros = 0
        while (zeros < input58.size && input58[zeros].toInt() == 0) zeros++
        val decoded = ByteArray(input.length)
        var outStart = decoded.size
        var start = zeros
        while (start < input58.size) {
            decoded[--outStart] = divmod(input58, start, 58, 256).toByte()
            if (input58[start].toInt() == 0) start++
        }
        while (outStart < decoded.size && decoded[outStart].toInt() == 0) outStart++
        return ByteArray(zeros) + decoded.copyOfRange(outStart, decoded.size)
    }

    /** Decodes [input] and returns null unless it is exactly [size] bytes. */
    @JvmStatic
    public fun decodeOrNull(input: String, size: Int): ByteArray? = try {
        decode(input).takeIf { it.size == size }
    } catch (e: IllegalArgumentException) {
        null
    }

    private fun divmod(number: ByteArray, firstDigit: Int, base: Int, divisor: Int): Int {
        var remainder = 0
        for (i in firstDigit until number.size) {
            val digit = number[i].toInt() and 0xff
            val temp = remainder * base + digit
            number[i] = (temp / divisor).toByte()
            remainder = temp % divisor
        }
        return remainder
    }
}
