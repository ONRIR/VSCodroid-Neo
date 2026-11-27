package com.vscodroid.setup

import android.content.Context
import com.vscodroid.util.Logger
import java.io.File

/**
 * Puts the `neolib` helper where the terminal can run it:
 * `~/.vscodroid/neolib.py`, started with `python3 ~/.vscodroid/neolib.py`.
 *
 * It adds C++ libraries from inside the app (pinned header-only libraries and
 * GitHub clones into `~/libs`). The script is a plain asset and is rewritten on
 * every launch, so a newer app brings the newer script. Never fatal: if the copy
 * fails the app starts as before and the only loss is the helper.
 */
object NeoLibInstaller {
    private const val TAG = "NeoLibInstaller"
    private const val ASSET = "neolib.py"

    fun install(context: Context) {
        try {
            val dir = File(context.filesDir, "home/.vscodroid")
            if (!dir.isDirectory && !dir.mkdirs()) return
            val bytes = context.assets.open(ASSET).use { it.readBytes() }
            val target = File(dir, ASSET)
            if (target.isFile && target.readBytes().contentEquals(bytes)) return
            val part = File(dir, "$ASSET.part")
            part.writeBytes(bytes)
            if (!part.renameTo(target)) {
                part.delete()
                Logger.w(TAG, "Could not place $ASSET")
            }
        } catch (e: Exception) {
            Logger.w(TAG, "Could not install $ASSET: ${e.message}")
        }
    }
}
