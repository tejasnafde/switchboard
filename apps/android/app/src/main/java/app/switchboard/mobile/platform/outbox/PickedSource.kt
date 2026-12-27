package app.switchboard.mobile.platform.outbox

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import app.switchboard.mobile.domain.composer.ComposerImageSource

/** What the provider of a picked or shared [uri] says about it: name, type and size. */
fun ContentResolver.composerSource(uri: Uri): ComposerImageSource {
    val (name, size) = runCatching {
        query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            val sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE)
            cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let(cursor::getString) to
                sizeColumn.takeIf { it >= 0 && !cursor.isNull(it) }?.let(cursor::getLong)
        }
    }.getOrNull() ?: (null to null)
    return ComposerImageSource(
        contentUri = uri.toString(),
        mimeType = getType(uri),
        displayName = name ?: uri.lastPathSegment ?: "file",
        sizeBytes = size,
    )
}
