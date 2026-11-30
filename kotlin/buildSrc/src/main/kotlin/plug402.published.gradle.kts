// A library module that is published to Maven Central (io.github.samuelsramko:<module>).
// Publishing itself (Central Portal upload, signing) is not configured yet: this sets up the
// publication, POM metadata and the sources/javadoc jars Central requires, nothing more. When we
// publish, this moves to the vanniktech gradle-maven-publish-plugin (com.vanniktech.maven.publish).

plugins {
    id("plug402.kotlin-base")
    `maven-publish`
}

kotlin {
    explicitApi()
}

java {
    withSourcesJar()
    withJavadocJar()
}

publishing {
    publications {
        register<MavenPublication>("maven") {
            from(components["java"])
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
    }
}
