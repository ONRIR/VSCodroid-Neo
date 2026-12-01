package com.vscodroid

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * That the rule keeping the terminal's composing word on the cursor's row is
 * installed where every page load passes, and still aimed at the workbench rule
 * it overrides.
 *
 * Source-level, like [TouchContextMenuWiringTest], with the same ceiling: it
 * holds the selector to the names the shipped workbench uses today and cannot
 * notice a VS Code bump renaming them. What catches that is typing with a
 * composing keyboard in the Terminal panel on a phone: the word being typed
 * must sit on the line being typed, not under it.
 */
class TerminalCompositionCssWiringTest {

    private companion object {
        const val MODERN_UI_RULE =
            ".modern-ui.monaco-workbench .part.panel .pane-body.integrated-terminal .xterm .xterm-helpers"
    }

    /** Comments blanked, because the KDoc names everything the cases look for. */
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
    fun `the rule is installed from the path every page load takes`() {
        val src = source()
        assertTrue(
            src.contains("internal fun MainActivity.injectTerminalCompositionCSS()"),
            "injectTerminalCompositionCSS is gone, so a composing keyboard shows the word " +
                "being typed 8px under the cursor's row in the Terminal panel",
        )
        val bridgeToken = SourceScan.body(src, "internal fun MainActivity.injectBridgeToken(")
        assertTrue(
            bridgeToken.contains("injectTerminalCompositionCSS()"),
            "injectTerminalCompositionCSS() is not called from injectBridgeToken, which is the " +
                "one path that runs again after the workbench switches folders by navigating " +
                "its own WebView. Installed anywhere else it is missing from the second folder on.",
        )
    }

    @Test
    fun `the rule still matches the modern-UI rule it overrides`() {
        val script = SourceScan.scriptBody(source(), "internal fun MainActivity.injectTerminalCompositionCSS(")
        listOf(
            MODERN_UI_RULE to "the selector no longer matches the workbench's modern-UI rule " +
                "(top: var(--vscode-spacing-size80) on .xterm-helpers), so it overrides nothing",
            "top: 0 !important" to "the override itself is gone: the workbench's 8px offset " +
                "wins again and the composing word drops under the line",
            "vscodroid-terminal-composition-css" to "the id guard is gone, so every page load " +
                "appends another copy of the style",
        ).forEach { (name, why) ->
            assertTrue(script.contains(name), "injectTerminalCompositionCSS: $why")
        }
    }
}
