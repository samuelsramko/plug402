import com.vanniktech.maven.publish.JavadocJar
import com.vanniktech.maven.publish.KotlinJvm
import com.vanniktech.maven.publish.SourcesJar

// A library module that is published to Maven Central (io.github.samuelsramko:<module>), through
// the Central Portal with the vanniktech gradle-maven-publish-plugin. Coordinates come from the
// root gradle.properties (group, version) and the module name (artifactId).
//
// - Local builds and CI need no secrets: `./gradlew build publishToMavenLocal` works unsigned.
// - Signing is on only when an in-memory GPG key is supplied (ORG_GRADLE_PROJECT_signingInMemoryKey,
//   optionally ..._signingInMemoryKeyPassword), as the release workflow does.
// - `publishToMavenCentral` uploads a deployment that a human then publishes on
//   central.sonatype.com (automaticRelease = false). See RELEASING.md and release-maven.yml.

plugins {
    id("plug402.kotlin-base")
    id("com.vanniktech.maven.publish")
}

kotlin {
    explicitApi()
}

mavenPublishing {
    // The javadoc jar Central requires: empty (the sources are Kotlin; KDoc is in the sources jar).
    configure(KotlinJvm(javadocJar = JavadocJar.Empty(), sourcesJar = SourcesJar.Sources()))

    publishToMavenCentral(automaticRelease = false)

    if (providers.gradleProperty("signingInMemoryKey").isPresent) {
        signAllPublications()
    }

    pom {
        name.set(project.name)
        description.set(provider { project.description })
        url.set("https://github.com/samuelsramko/plug402")
        inceptionYear.set("2026")
        licenses {
            license {
                name.set("Apache-2.0")
                url.set("https://www.apache.org/licenses/LICENSE-2.0.txt")
                distribution.set("repo")
            }
        }
        developers {
            developer {
                id.set("samuelsramko")
                name.set("samuelsramko")
                url.set("https://github.com/samuelsramko")
            }
        }
        scm {
            url.set("https://github.com/samuelsramko/plug402")
            connection.set("scm:git:https://github.com/samuelsramko/plug402.git")
            developerConnection.set("scm:git:ssh://git@github.com/samuelsramko/plug402.git")
        }
    }
}
