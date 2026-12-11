package app.switchboard.mobile.domain.thread

import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue

/**
 * What a changed-file card keeps when "Keep file diffs" (Settings > Storage)
 * is off: the line counts the backend measured before it dropped the two file
 * versions. The card still names the file and how much moved, it has nothing
 * to expand and it cannot be reverted.
 *
 * The wire shape also carries `reason`, which only ever names the setting.
 * Every reason shows the same notice on a phone, so nothing here reads it.
 */
data class FileDiffOmission(
    val addedLines: Int,
    val removedLines: Int,
    val countsExact: Boolean,
)

/** The parts of `src/shared/file-diff-storage.ts` a phone needs. */
object FileDiffStorage {
    /** `FILE_DIFF_OMITTED_NOTICE`, word for word: what every client says where the diff would have been. */
    const val OMITTED_NOTICE = "File diffs are off in Settings > Storage."

    /**
     * Null when the field is absent, which covers every card from a backend
     * that keeps diffs and every card an older build wrote to the cache.
     */
    fun decode(value: JsonValue?): FileDiffOmission? {
        val raw = value as? JsonObject ?: return null
        return FileDiffOmission(
            addedLines = raw.count("addedLines"),
            removedLines = raw.count("removedLines"),
            // Exact unless the backend says otherwise, so a card without the
            // field does not grow a "~" it never had.
            countsExact = (raw.values["countsExact"] as? JsonBoolean)?.value ?: true,
        )
    }

    /** The cached form. `reason` goes back out so a cache row keeps the wire shape. */
    fun encode(omission: FileDiffOmission): JsonObject = JsonObject(
        linkedMapOf<String, JsonValue>(
            "reason" to JsonString(SETTING_REASON),
            "addedLines" to JsonNumber(omission.addedLines.toString()),
            "removedLines" to JsonNumber(omission.removedLines.toString()),
            "countsExact" to JsonBoolean(omission.countsExact),
        ),
    )

    /**
     * `isQuietFileDiff` in `src/shared/file-diff-storage.ts`: a counted card
     * for a change this chat's edit tools did not make has nothing to read and
     * nothing to do, so no row is built for one an older backend stored.
     */
    fun isQuiet(raw: JsonObject): Boolean {
        if (raw.values["diffOmitted"] !is JsonObject) return false
        return (raw.values["wroteIt"] as? JsonBoolean)?.value == false ||
            (raw.values["noRevert"] as? JsonString)?.value == "outside"
    }

    private const val SETTING_REASON = "setting"

    private fun JsonObject.count(key: String): Int =
        (values[key] as? JsonNumber)?.source?.toIntOrNull() ?: 0
}
