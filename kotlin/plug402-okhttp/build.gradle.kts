plugins {
    id("plug402.published")
}

description = "plug402 OkHttp interceptor (OkHttp and Retrofit pay x402 402 responses under a spend policy)"

dependencies {
    api(project(":plug402-core"))
    api(libs.okhttp)
    testImplementation(project(":plug402-testkit"))
    testImplementation(project(":plug402-web3j"))
    testImplementation(project(":plug402-sol4k"))
    testImplementation(libs.okhttp.mockwebserver3)
}
