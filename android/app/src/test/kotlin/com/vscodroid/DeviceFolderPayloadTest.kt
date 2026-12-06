package com.vscodroid

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * That the storage screen reads the keys the app actually sends it.
 *
 * `deviceFolderCopiesAsJson` writes JSON and the `vscodroid.manageDeviceFolders`
 * command in the bundled bridge extension reads it, and between the two there is
 * nothing a compiler or a lint pass can check. Measured before this file
 * existed: renaming a key in the producer left the whole unit suite green.
 *
 * A missing identity or display field can describe the wrong folder or send a
 * removal without its hash. Every removal requires explicit confirmation rather
 * than a per-row eligibility flag.
 *
 * The producer is allowed to send more than is read: `lastOpened` is sent and
 * nothing uses it today. The direction that costs something is a key the
 * consumer reads and the producer does not send.
 *
 * `scripts/check-bridge-api-spec.py` does not cover this and says so in its own
 * header: it compares method names, parameters and return types, and what the
 * JSON keys are is left to a person reading. `BridgeApiSpecParityTest` states
 * the same limit.
 */
class DeviceFolderPayloadTest {

    private val producerSource = File("src/main/kotlin/com/vscodroid/MainActivitySafCoordinator.kt")

    /** Every key `deviceFolderCopiesAsJson` puts, read off the one loop that builds them. */
    private fun sent(): Set<String> {
        check(producerSource.isFile) {
            "MainActivity.kt not found at ${producerSource.absolutePath}; this test " +
                "would otherwise pass by looking at nothing"
        }
        return Regex("""put\("(\w+)", mirror\.\w+\)""")
            .findAll(producerSource.readText())
            .map { it.groupValues[1] }
            .toSet()
    }

    /**
     * The bundled extension, found by prefix rather than by version.
     *
     * The directory name carries the extension's version and moves with every
     * release of it, so naming one here would leave this test silently reading
     * nothing the next time it is bumped.
     */
    private fun consumerSource(): File {
        val root = File("src/main/assets/extensions")
        val matches = root.listFiles { entry: File ->
            entry.isDirectory && entry.name.startsWith("vscodroid.vscodroid-saf-bridge-")
        }?.toList().orEmpty()

        assertEquals(
            1, matches.size,
            "expected exactly one bundled SAF bridge extension under ${root.absolutePath}; " +
                "found ${matches.map { it.name }}",
        )
        val script = File(matches.single(), "extension.js")
        assertTrue(script.isFile) { "no extension.js in ${matches.single().name}" }
        return script
    }

    /**
     * Every key the quick pick reads off one listed copy.
     *
     * The `manageDeviceFolders` command body only, from its `registerCommand`
     * call to the next one. The whole script cannot be scanned: `m` is also the
     * parameter of the `vscodroid.console.emit` handler, which reads `m.type` and
     * `m.id` off a message from the floating console and has nothing to do with a
     * folder copy. Scanning the file counted those two as fields the storage
     * screen reads and reported a payload defect that was not there.
     *
     * Sliced by the command name and the next registration rather than by line
     * numbers, and both ends are checked, so a renamed or moved command fails
     * here instead of quietly scanning nothing.
     */
    private fun read(): Set<String> {
        val source = consumerSource().readText()
        val registration = Regex("""registerCommand\(\s*'vscodroid\.manageDeviceFolders'""").find(source)
            ?: error("no vscodroid.manageDeviceFolders registration in ${consumerSource().path}")
        val nextCommand = source.indexOf("registerCommand(", registration.range.last + 1)
        val body = source.substring(
            registration.range.first,
            if (nextCommand > 0) nextCommand else source.length,
        )
        val keys = Regex("""\bm\.([A-Za-z_][A-Za-z0-9_]*)""")
            .findAll(body)
            .map { it.groupValues[1] }
            .toSet()
        check(keys.isNotEmpty()) {
            "no reads of the listed copy were found in the manageDeviceFolders command; " +
                "the body was sliced from offset ${registration.range.first}"
        }
        return keys
    }

    @Test
    fun `the screen finds every field it reads`() {
        val sent = sent()
        val read = read()

        // Controls, both directions. A regex that matched nothing would make the
        // subset check below pass by comparing two empty sets, and this file
        // would go on reporting green over a payload nobody was reading.
        val required = setOf("hash", "name", "bytes", "granted")
        assertTrue(sent.containsAll(required)) {
            "required payload fields are missing from deviceFolderCopiesAsJson: ${required - sent}"
        }
        assertTrue(read.containsAll(required)) {
            "required field reads are missing from manageDeviceFolders: ${required - read}"
        }
        assertFalse("reclaimable" in sent) {
            "dead field 'reclaimable' must not be emitted by deviceFolderCopiesAsJson"
        }

        assertEquals(
            emptySet<String>(), read - sent,
            "the storage screen reads fields the app does not send. Each one arrives as " +
                "undefined and cannot identify or describe the selected copy reliably. " +
                "Producer: ${producerSource.path}; consumer: ${consumerSource().path}.",
        )
    }
}
