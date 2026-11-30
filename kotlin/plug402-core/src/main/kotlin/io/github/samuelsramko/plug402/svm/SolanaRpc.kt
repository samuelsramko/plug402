package io.github.samuelsramko.plug402.svm

import io.github.samuelsramko.plug402.Networks

/** The token program that owns a mint and the mint's decimals (needed by `TransferChecked`). */
public data class MintInfo(val tokenProgram: String, val decimals: Int) {
    init {
        require(decimals in 0..255) { "decimals must fit a u8" }
    }
}

/**
 * The few Solana RPC reads an exact payment may need. None is needed when the 402 carries
 * `extra.recentBlockhash` and the mint is known ([KnownMints] or configured on the client).
 * `plug402-sol4k` implements it over a sol4k `Connection`.
 */
public interface SolanaRpc {
    /** A recent blockhash (base58) on [network] (CAIP-2). */
    public fun getLatestBlockhash(network: String): String

    /** The owning token program and decimals of [mint] on [network]. */
    public fun getMintInfo(network: String, mint: String): MintInfo

    /**
     * True only when [address] is confirmed to exist. Used to skip creating a recipient's token
     * account; an error should return false so the idempotent creation is included.
     */
    public fun accountExists(network: String, address: String): Boolean
}

/** Mints whose token program and decimals are known without an RPC call. */
public object KnownMints {
    public const val USDC_MAINNET: String = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    public const val USDC_DEVNET: String = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"

    private val DEFAULTS: Map<String, MintInfo> = mapOf(
        key(Networks.SOLANA_MAINNET, USDC_MAINNET) to MintInfo(SolanaPrograms.TOKEN, 6),
        key(Networks.SOLANA_DEVNET, USDC_DEVNET) to MintInfo(SolanaPrograms.TOKEN, 6),
    )

    /** The built-in entry for [mint] on [network], or null. */
    @JvmStatic
    public fun lookup(network: String, mint: String): MintInfo? = DEFAULTS[key(network, mint)]

    internal fun key(network: String, mint: String): String = "$network|$mint"
}
