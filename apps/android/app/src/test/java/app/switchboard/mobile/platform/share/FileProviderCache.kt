package app.switchboard.mobile.platform.share

import androidx.core.content.FileProvider

/** FileProvider keeps its folders per process, while Robolectric gives each test a new filesDir. */
internal fun clearFileProviderCache() {
    val cache = FileProvider::class.java.getDeclaredField("sCache").apply { isAccessible = true }.get(null)
    (cache as MutableMap<*, *>).clear()
}
