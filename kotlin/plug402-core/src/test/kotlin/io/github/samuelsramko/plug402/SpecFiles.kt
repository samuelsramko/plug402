package io.github.samuelsramko.plug402

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import java.io.File

/** Locates `spec/` (set by the build as the system property `plug402.specDir`). */
object SpecFiles {
    val dir: File = File(System.getProperty("plug402.specDir") ?: "../../spec").canonicalFile

    fun vector(name: String): JsonElement? {
        val f = File(dir, "vectors/$name")
        return if (f.isFile) Json.parseToJsonElement(f.readText()) else null
    }
}
