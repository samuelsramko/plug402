import org.gradle.api.tasks.testing.logging.TestExceptionFormat
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

// Shared Kotlin/JVM settings for every plug402 module.

plugins {
    id("org.jetbrains.kotlin.jvm")
    `java-library`
}

val catalog = the<VersionCatalogsExtension>().named("libs")

// Main code: JVM 11 bytecode and the JDK 11 API (Android-friendly). A module can raise it in its
// own gradle.properties (plug402-web3j does, because web3j itself needs Java 17).
val mainJvm: Int = (findProperty("plug402.jvmTarget") as String).toInt()

// Test code runs on JDK 17+ only: it may use the JDK's Ed25519 and web3j.
val testJvm = 17

java {
    sourceCompatibility = JavaVersion.toVersion(mainJvm)
    targetCompatibility = JavaVersion.toVersion(mainJvm)
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.fromTarget(mainJvm.toString()))
        // Readable by Kotlin 2.2+ compilers in consuming projects.
        apiVersion.set(KotlinVersion.KOTLIN_2_2)
        languageVersion.set(KotlinVersion.KOTLIN_2_2)
        freeCompilerArgs.add("-Xjdk-release=$mainJvm")
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.release.set(mainJvm)
}

tasks.named<JavaCompile>("compileTestJava") {
    options.release.set(testJvm)
}

tasks.named<KotlinCompile>("compileTestKotlin") {
    compilerOptions {
        jvmTarget.set(JvmTarget.fromTarget(testJvm.toString()))
        freeCompilerArgs.set(listOf("-Xjdk-release=$testJvm"))
    }
}

listOf("testCompileClasspath", "testRuntimeClasspath").forEach { name ->
    configurations.named(name) {
        attributes.attribute(TargetJvmVersion.TARGET_JVM_VERSION_ATTRIBUTE, testJvm)
    }
}

dependencies {
    testImplementation(platform(catalog.findLibrary("junit-bom").get()))
    testImplementation(catalog.findLibrary("junit-jupiter").get())
    testImplementation(kotlin("test"))
    testRuntimeOnly(catalog.findLibrary("junit-platform-launcher").get())
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
    // The shared contract (spec/vectors) lives next to the language folders. It is a test input, so
    // a changed vector re-runs the tests instead of reusing cached results.
    val specDir = rootDir.resolve("../spec")
    systemProperty("plug402.specDir", specDir.absolutePath)
    inputs.dir(specDir).withPropertyName("spec").withPathSensitivity(PathSensitivity.RELATIVE)
    // Network tests run only when asked for explicitly.
    environment("PLUG402_E2E", System.getenv("PLUG402_E2E") ?: "")
    testLogging {
        events("failed", "skipped")
        exceptionFormat = TestExceptionFormat.FULL
    }
}
