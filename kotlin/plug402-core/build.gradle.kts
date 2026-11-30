plugins {
    id("plug402.published")
    id("org.jetbrains.kotlin.plugin.serialization")
}

description = "x402 v2/v1 client core: spend policy, receipts, ledgers, exact scheme for EVM (EIP-3009) and Solana"

dependencies {
    api(libs.kotlinx.serialization.json)
}
