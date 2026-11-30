// Test-only helpers shared by the modules' tests: an in-process mock x402 resource server
// (spec/README.md section 5), public test keys and a loader for spec/vectors. Not published.

plugins {
    id("plug402.kotlin-base")
}

dependencies {
    api(project(":plug402-core"))
    api(libs.web3j.crypto)
    api(libs.sol4k)
}
