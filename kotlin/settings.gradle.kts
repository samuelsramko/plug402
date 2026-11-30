rootProject.name = "plug402-kotlin"

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        mavenCentral()
    }
}

include(
    "plug402-core",
    "plug402-web3j",
    "plug402-sol4k",
    "plug402-okhttp",
    "plug402-ktor",
    "plug402-testkit",
)
