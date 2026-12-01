package com.vscodroid

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * That the write-back diagnostics are still attached at every point a save can end, and
 * still sit behind their switch. Source-level: it cannot show what a phone's folder
 * provider answers, which is what the diagnostics are for.
 */
class SafWriteDiagWiringTest {

    private fun read(vararg files: String): String =
        SourceScan.withoutComments(SourceScan.readAll(files.map { "src/main/kotlin/com/vscodroid/$it" }))

    @Test
    fun `every end of a save reports through the diagnostics`() {
        val writer = read("storage/SafOutboundWriter.kt")
        listOf(
            "\"write\", localFile.name," to "the result of the write to the original",
            "the phone folder now reports" to "the read-back of the original's size after a write",
            "lastError" to "the real exception behind a failed write",
            "NOT written to the original: the phone copy changed" to "a save kept off the original",
            "permissionState(job.safTreeUri)" to "the folder grant check on each job",
        ).forEach { (text, what) ->
            assertTrue(writer.contains(text), "SafOutboundWriter no longer reports $what")
        }
        assertTrue(read("storage/SafMirrorWatcher.kt").contains("SafWriteDiag.record(\n        \"event\""), "the mirror event is no longer logged")
        assertTrue(read("storage/SafDocumentClient.kt").contains("created in the original folder"), "a created file's result is no longer logged")
    }

    @Test
    fun `the diagnostics are gated by their switch and wired from the screen`() {
        val diag = read("storage/SafWriteDiag.kt")
        assertTrue(diag.contains("NeoFlags.SAF_WRITE_DIAG"), "SafWriteDiag no longer checks its switch")
        val main = read("MainActivity.kt")
        assertTrue(main.contains("SafWriteDiag.attach(applicationContext)"), "the screen no longer attaches the diagnostics")
        assertTrue(main.contains("SafWriteDiag.notifier"), "the screen no longer sets the notice")
    }
}
