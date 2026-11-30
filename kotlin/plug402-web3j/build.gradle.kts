plugins {
    id("plug402.published")
}

description = "plug402 EVM signer from web3j Credentials (EIP-712 typed data)"

dependencies {
    api(project(":plug402-core"))
    api(libs.web3j.crypto)
    testImplementation(project(":plug402-testkit"))
}

// The module is compiled against web3j 4.12 (Java 17). CI on JDK 21 also runs its tests with a
// newer web3j on the runtime classpath, as an application on Java 21 would have it:
//   ./gradlew :plug402-web3j:test -Pplug402.web3jTestVersion=6.1.0
providers.gradleProperty("plug402.web3jTestVersion").orNull?.let { version ->
    configurations.named("testRuntimeClasspath") {
        attributes.attribute(TargetJvmVersion.TARGET_JVM_VERSION_ATTRIBUTE, 21)
        resolutionStrategy.eachDependency {
            if (requested.group == "org.web3j") useVersion(version)
        }
    }
}
