package com.vscodroid

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * That the Explorer Refresh button's phone-folder sync is wired end to end and sits behind
 * its switch. Source-level: how the phone's WebView and storage provider behave is a phone test.
 */
class RefreshSyncsPhoneWiringTest {

    private fun source(): String =
        SourceScan.withoutComments(
            SourceScan.readAll(
                listOf(
                    "src/main/kotlin/com/vscodroid/MainActivity.kt",
                    "src/main/kotlin/com/vscodroid/MainActivityPageScripts.kt",
                    "src/main/kotlin/com/vscodroid/MainActivitySafCoordinator.kt",
                    "src/main/kotlin/com/vscodroid/bridge/AndroidBridge.kt",
                )
            )
        )

    @Test
    fun `the page script is installed on the page-load path behind its switch`() {
        val bridgeToken = SourceScan.body(source(), "internal fun MainActivity.injectBridgeToken(")
        assertTrue(bridgeToken.contains("injectRefreshSyncsPhone()"), "injectRefreshSyncsPhone() is not called from injectBridgeToken")
        assertTrue(bridgeToken.contains("NeoFlags.REFRESH_SYNCS_PHONE"), "the call no longer sits behind NeoFlags.REFRESH_SYNCS_PHONE")
    }

    @Test
    fun `the script asks the token-checked bridge method and does not swallow the click`() {
        val script = SourceScan.scriptBody(source(), "internal fun MainActivity.injectRefreshSyncsPhone(")
        assertTrue(script.contains("Refresh Explorer"), "the Refresh Explorer button is no longer targeted")
        assertTrue(script.contains("AndroidBridge.syncOpenDeviceFolder(token)"), "the script does not call the bridge method")
        assertTrue(!script.contains("stopPropagation") && !script.contains("preventDefault"), "the click must still reach the Explorer")
        assertTrue(script.contains("-monaco-gesturetap"), "a finger tap produces the editor's tap gesture and no click, so it must be listened for")
        assertTrue(script.contains("touchend"), "the touchend fallback is gone")
        assertTrue(script.contains("reclick"), "the re-click guard is gone, so the refresh could loop")
    }

    @Test
    fun `the bridge method checks the token and the activity starts a refresh open`() {
        val src = source()
        val bridge = SourceScan.body(src, "fun syncOpenDeviceFolder(")
        assertTrue(bridge.contains("validateToken(authToken)"), "syncOpenDeviceFolder does not check the session token")
        assertTrue(src.contains("onSyncOpenDeviceFolder = { startRefreshSync() }"), "MainActivity does not wire startRefreshSync")
        val start = SourceScan.body(src, "internal fun MainActivity.startRefreshSync(")
        assertTrue(start.contains("refresh = true") && start.contains("navigate = false"), "the refresh open must not navigate")
        assertTrue(start.contains("syncingFolder != null"), "a running sync is no longer skipped")
    }

    @Test
    fun `the page is told when the sync ends however it ends`() {
        val src = source()
        assertTrue(src.contains("if (refresh) notifyRefreshSyncDone()"), "the page is not told when a refresh sync is over")
    }
}
