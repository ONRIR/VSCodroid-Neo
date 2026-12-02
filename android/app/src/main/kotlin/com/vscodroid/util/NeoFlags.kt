package com.vscodroid.util

import android.content.Context

/**
 * Switches for the two behaviours added in the Neo test builds. Each one defaults
 * to on and is read from the preferences file `neo_flags`, so a switch can be turned
 * off without a new build (`adb shell run-as com.vscodroid ...` or by clearing the
 * file), and each lives in its own commit so it can also be reverted whole.
 */
internal object NeoFlags {
    private const val FILE = "neo_flags"

    /** Save As > Local falls back to the editor's download path instead of failing silently. */
    const val SAVE_AS_LOCAL_FIX = "save_as_local_fix"

    /** Per-save write-back diagnostics: a notice and a log line per save. */
    const val SAF_WRITE_DIAG = "saf_write_diag"

    /** The Explorer Refresh button also re-syncs the open phone folder. */
    const val REFRESH_SYNCS_PHONE = "refresh_syncs_phone"

    /** Every extension may use the proposed APIs its own manifest declares (code-server style). Read when the server starts. */
    const val PROPOSED_API_ALL = "proposed_api_all"

    /** The user's settings, keybindings and snippets live in the server's user data directory on the phone, not in the WebView. Read when the server starts. */
    const val SETTINGS_ON_DISK = "settings_on_disk"

    /** /proxy/<port>/ on the editor's own address reaches a dev server on this phone. Read when the server starts. */
    const val PORT_PROXY = "port_proxy"

    fun isOn(context: Context, key: String): Boolean =
        try {
            context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean(key, true)
        } catch (e: Exception) {
            true
        }
}
