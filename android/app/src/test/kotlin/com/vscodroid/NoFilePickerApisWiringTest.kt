package com.vscodroid

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * That the script removing the browser file-picker APIs is installed on the path every
 * page load takes, behind its switch, and still names all three APIs.
 *
 * Source-level, like [TerminalCompositionCssWiringTest]. What it cannot show is how the
 * phone's WebView behaves: that is a phone test of Save As > Local.
 */
class NoFilePickerApisWiringTest {

    private fun source(): String =
        SourceScan.withoutComments(
            SourceScan.readAll(
                listOf(
                    "src/main/kotlin/com/vscodroid/MainActivity.kt",
                    "src/main/kotlin/com/vscodroid/MainActivityPageScripts.kt",
                )
            )
        )

    @Test
    fun `it runs from the page-load path and only while its switch is on`() {
        val src = source()
        val bridgeToken = SourceScan.body(src, "internal fun MainActivity.injectBridgeToken(")
        assertTrue(bridgeToken.contains("injectNoFilePickerApis()"), "injectNoFilePickerApis() is not called from injectBridgeToken")
        assertTrue(bridgeToken.contains("NeoFlags.SAVE_AS_LOCAL_FIX"), "the call no longer sits behind NeoFlags.SAVE_AS_LOCAL_FIX")
    }

    @Test
    fun `it removes all three picker APIs`() {
        val script = SourceScan.scriptBody(source(), "internal fun MainActivity.injectNoFilePickerApis(")
        listOf("showDirectoryPicker", "showSaveFilePicker", "showOpenFilePicker").forEach {
            assertTrue(script.contains(it), "$it is no longer removed, so the editor may again find half the pickers")
        }
    }
}
