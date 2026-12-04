package app.switchboard.mobile.platform.log

import android.os.Process
import android.os.SystemClock
import java.util.Collections

/**
 * Reopen timing as `[perf]` log lines, read with `adb logcat -s SB`:
 * - `cold <mark> <ms>`: each mark once per process, from the process start;
 * - `warm live <ms>`: from a return to the foreground to the first frame
 *   on a ready socket after it.
 */
object PerfMarks {
    private val done = Collections.synchronizedSet(mutableSetOf<String>())

    @Volatile
    private var foregroundAtNs: Long? = null

    fun cold(mark: String) {
        if (!done.add(mark)) return
        // JVM unit tests run against the android.jar stubs, which throw.
        val sinceStart = runCatching { SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime() }
            .getOrNull() ?: return
        SbLog.i(SCOPE, "cold $mark $sinceStart ms")
    }

    fun foreground() {
        foregroundAtNs = System.nanoTime()
    }

    fun live() {
        cold("live")
        val since = synchronized(this) { foregroundAtNs.also { foregroundAtNs = null } } ?: return
        SbLog.i(SCOPE, "warm live ${(System.nanoTime() - since) / 1_000_000} ms")
    }

    private const val SCOPE = "perf"
}
