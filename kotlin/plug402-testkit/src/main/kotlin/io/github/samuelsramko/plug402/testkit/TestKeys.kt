package io.github.samuelsramko.plug402.testkit

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.sol4k.Keypair
import java.io.File

/**
 * Public test keys only (CLAUDE.md): the well-known Anvil/Hardhat account #0 and Solana keypairs
 * from fixed seeds. They never hold real funds.
 */
object TestKeys {
    /** Anvil/Hardhat account #0, published in every Foundry/Hardhat install. */
    const val EVM_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
    const val EVM_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"

    /** The ed25519 keypair from a 32-byte seed of [byte] (0x01 is the payer of spec/vectors). */
    fun solanaKeypair(byte: Int = 1): Keypair = Keypair.fromSecretKey(ByteArray(32) { byte.toByte() })

    /** Public keys of seeds 0x01, 0x02, 0x03 (payer, fee payer, payTo in spec/vectors/svm-exact.json). */
    const val SOLANA_PAYER = "AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9"
    const val SOLANA_FEE_PAYER = "9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu"
    const val SOLANA_PAY_TO = "GyGKxMyg1p9SsHfm15MkNUu1u9TN2JtTspcdmrtGUdse"

    const val BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
    const val DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
    const val BLOCKHASH = "USxhdMQhkMoYC52vEK6giwuQeu2F5SWuXeqS3EeyidB"
}

/** Reads `spec/vectors/<name>`; null when the file does not exist (yet). */
object SpecVectors {
    val dir: File = File(System.getProperty("plug402.specDir") ?: "../../spec").canonicalFile

    fun load(name: String): JsonObject? {
        val f = File(dir, "vectors/$name")
        return if (f.isFile) Json.parseToJsonElement(f.readText()).jsonObject else null
    }
}
