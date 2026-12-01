package com.vscodroid.storage

import android.content.Context
import android.net.Uri
import com.vscodroid.util.Logger
import com.vscodroid.util.NeoFlags
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Per-save diagnostics for the write-back to a device folder, for the Neo test builds.
 *
 * It answers one question for each save: did the bytes reach the ORIGINAL file on the
 * phone, or only the editor's internal mirror. A line is written for the mirror event,
 * the job, and the result of the write, with the real exception when one happened and
 * the state of the folder's permission grant. The result lines can also be shown as a
 * short notice through [notifier]. Nothing here changes what is written or when:
 * every hook is a read-only call placed beside the existing code.
 *
 * Switched by [NeoFlags.SAF_WRITE_DIAG]. The log is `saf-writeback-diag.log` in the
 * app's files folder, capped, newest at the end.
 */
internal object SafWriteDiag {
    private const val LOG_NAME = "saf-writeback-diag.log"
    private const val MAX_BYTES = 256 * 1024
    private const val TAG = "SafWriteDiag"

    @Volatile private var appContext: Context? = null

    /** Shows a short notice for a result line; set by the screen, which owns the toast. */
    @Volatile var notifier: ((String) -> Unit)? = null

    private val lock = Any()

    fun attach(context: Context) {
        appContext = context.applicationContext
    }

    fun isOn(): Boolean {
        val context = appContext ?: return false
        return NeoFlags.isOn(context, NeoFlags.SAF_WRITE_DIAG)
    }

    /** Whether the app still holds a persisted grant for [treeUri], and whether it can write. */
    fun permissionState(treeUri: Uri?): String {
        val context = appContext ?: return "grant: unknown"
        if (treeUri == null) return "grant: no folder tree on this job"
        return try {
            val grant = context.contentResolver.persistedUriPermissions.firstOrNull { it.uri == treeUri }
            if (grant == null) "grant: NONE persisted for this folder"
            else "grant: read=${grant.isReadPermission} write=${grant.isWritePermission}"
        } catch (e: Exception) {
            "grant: check failed (${e.javaClass.simpleName})"
        }
    }

    fun record(stage: String, name: String, detail: String, notify: Boolean = false) {
        if (!isOn()) return
        val stamp = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
        val line = "$stamp $stage $name: $detail"
        Logger.d(TAG, line)
        append(line)
        if (notify) {
            try {
                notifier?.invoke("Neo diag: $stage $name: $detail")
            } catch (e: Exception) {
                Logger.w(TAG, "Diagnostic notice failed", e)
            }
        }
    }

    private fun append(line: String) {
        val context = appContext ?: return
        try {
            synchronized(lock) {
                val file = File(context.filesDir, LOG_NAME)
                if (file.exists() && file.length() > MAX_BYTES) {
                    val tail = file.readText().takeLast(MAX_BYTES / 2)
                    file.writeText(tail)
                }
                file.appendText(line + "\n")
            }
        } catch (e: Exception) {
            Logger.w(TAG, "Could not append to the diagnostic log", e)
        }
    }
}
