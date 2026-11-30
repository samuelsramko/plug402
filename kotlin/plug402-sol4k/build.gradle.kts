plugins {
    id("plug402.published")
}

description = "plug402 Solana signer and RPC from sol4k (Keypair, Connection)"

dependencies {
    api(project(":plug402-core"))
    api(libs.sol4k)
    testImplementation(project(":plug402-testkit"))
}
