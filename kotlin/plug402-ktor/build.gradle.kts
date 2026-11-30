plugins {
    id("plug402.published")
}

description = "plug402 Ktor client plugin (pays x402 402 responses under a spend policy)"

dependencies {
    api(project(":plug402-core"))
    api(libs.ktor.client.core)
    implementation(libs.kotlinx.coroutines.core)
    testImplementation(project(":plug402-testkit"))
    testImplementation(project(":plug402-web3j"))
    testImplementation(project(":plug402-sol4k"))
    testImplementation(libs.ktor.client.mock)
}
