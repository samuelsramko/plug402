package io.github.samuelsramko.plug402.evm

/** Keccak-256 as used by Ethereum (original Keccak padding, not SHA3-256). */
public object Keccak256 {
    private const val RATE = 136

    private val RC = listOf(
        0x0000000000000001uL, 0x0000000000008082uL, 0x800000000000808AuL, 0x8000000080008000uL,
        0x000000000000808BuL, 0x0000000080000001uL, 0x8000000080008081uL, 0x8000000000008009uL,
        0x000000000000008AuL, 0x0000000000000088uL, 0x0000000080008009uL, 0x000000008000000AuL,
        0x000000008000808BuL, 0x800000000000008BuL, 0x8000000000008089uL, 0x8000000000008003uL,
        0x8000000000008002uL, 0x8000000000000080uL, 0x000000000000800AuL, 0x800000008000000AuL,
        0x8000000080008081uL, 0x8000000000008080uL, 0x0000000080000001uL, 0x8000000080008008uL,
    ).map { it.toLong() }.toLongArray()

    // Rotation offsets indexed by x + 5y.
    private val ROT = intArrayOf(
        0, 1, 62, 28, 27,
        36, 44, 6, 55, 20,
        3, 10, 43, 25, 39,
        41, 45, 15, 21, 8,
        18, 2, 61, 56, 14,
    )

    @JvmStatic
    public fun hash(input: ByteArray): ByteArray {
        val state = LongArray(25)
        val padded = pad(input)
        var offset = 0
        while (offset < padded.size) {
            for (i in 0 until RATE / 8) {
                state[i] = state[i] xor readLong(padded, offset + 8 * i)
            }
            permute(state)
            offset += RATE
        }
        val out = ByteArray(32)
        for (i in 0 until 4) {
            val lane = state[i]
            for (b in 0 until 8) out[8 * i + b] = (lane ushr (8 * b)).toByte()
        }
        return out
    }

    private fun pad(input: ByteArray): ByteArray {
        val blocks = input.size / RATE + 1
        val out = ByteArray(blocks * RATE)
        System.arraycopy(input, 0, out, 0, input.size)
        out[input.size] = (out[input.size].toInt() xor 0x01).toByte()
        out[out.size - 1] = (out[out.size - 1].toInt() xor 0x80).toByte()
        return out
    }

    private fun readLong(b: ByteArray, off: Int): Long {
        var v = 0L
        for (i in 7 downTo 0) v = (v shl 8) or (b[off + i].toLong() and 0xff)
        return v
    }

    private fun permute(a: LongArray) {
        val c = LongArray(5)
        val b = LongArray(25)
        for (round in 0 until 24) {
            // theta
            for (x in 0 until 5) c[x] = a[x] xor a[x + 5] xor a[x + 10] xor a[x + 15] xor a[x + 20]
            for (x in 0 until 5) {
                val d = c[(x + 4) % 5] xor java.lang.Long.rotateLeft(c[(x + 1) % 5], 1)
                for (y in 0 until 25 step 5) a[x + y] = a[x + y] xor d
            }
            // rho and pi
            for (x in 0 until 5) {
                for (y in 0 until 5) {
                    val nx = y
                    val ny = (2 * x + 3 * y) % 5
                    b[nx + 5 * ny] = java.lang.Long.rotateLeft(a[x + 5 * y], ROT[x + 5 * y])
                }
            }
            // chi
            for (y in 0 until 25 step 5) {
                for (x in 0 until 5) {
                    a[x + y] = b[x + y] xor (b[(x + 1) % 5 + y].inv() and b[(x + 2) % 5 + y])
                }
            }
            // iota
            a[0] = a[0] xor RC[round]
        }
    }
}
