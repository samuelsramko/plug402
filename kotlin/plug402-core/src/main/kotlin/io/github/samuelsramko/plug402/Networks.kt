package io.github.samuelsramko.plug402

/** Network ids: CAIP-2 for x402 v2, and the v1 names plug402 v0.1 supports (spec 2). */
public object Networks {
    public const val BASE: String = "eip155:8453"
    public const val BASE_SEPOLIA: String = "eip155:84532"
    public const val SOLANA_MAINNET: String = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
    public const val SOLANA_DEVNET: String = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"

    /** v1 network name to CAIP-2. Any other v1 name is unsupported (`network-not-allowed`). */
    public val V1_NAMES: Map<String, String> = mapOf(
        "base" to BASE,
        "base-sepolia" to BASE_SEPOLIA,
        "solana" to SOLANA_MAINNET,
        "solana-devnet" to SOLANA_DEVNET,
    )

    /** The CAIP-2 id for a v1 name, or null when the name is not supported. */
    @JvmStatic
    public fun fromV1(name: String): String? = V1_NAMES[name]

    @JvmStatic
    public fun isEvm(network: String?): Boolean = network != null && network.startsWith("eip155:")

    @JvmStatic
    public fun isSolana(network: String?): Boolean = network != null && network.startsWith("solana:")

    /**
     * Compares two addresses (assets or recipients) on [network]: EVM addresses case-insensitively,
     * everything else (Solana) exactly.
     */
    @JvmStatic
    public fun sameAddress(network: String?, a: String, b: String): Boolean =
        if (isEvm(network)) a.equals(b, ignoreCase = true) else a == b
}
