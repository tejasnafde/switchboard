package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString

/** Minimal key-value backing store for client-local project visibility preferences. */
interface ProjectAnchorStorage {
    fun getString(key: String): String?

    fun putString(key: String, value: String)
}

/**
 * Persists ONLY per-client visibility filters (hidden machines and hidden
 * projects) in SharedPreferences across app restarts. Cross-machine folder
 * links, dismissed suggestions, and Keep separate overrides live in each
 * backend's `project_links` table (synced via [app.switchboard.mobile.data.remote.ProjectLinksSync]).
 */
class ProjectAnchorStore(
    private val storage: ProjectAnchorStorage,
    private val ignoredMachineIds: Set<String> = emptySet(),
) {
    fun loadVisibility(): ProjectVisibilityFilter {
        val raw = storage.getString(KEY_VISIBILITY_JSON) ?: return ProjectVisibilityFilter()
        val obj = runCatching { JsonCodec.parse(raw) }.getOrNull() as? JsonObject
            ?: return ProjectVisibilityFilter()
        val hiddenMachines = (obj.values["hiddenMachineIds"] as? JsonArray)
            ?.values
            ?.mapNotNull { (it as? JsonString)?.value?.takeIf(String::isNotBlank) }
            ?.toSet()
            .orEmpty()
        val hiddenProjects = (obj.values["hiddenAnchorKeys"] as? JsonArray)
            ?.values
            ?.mapNotNull { (it as? JsonString)?.value?.takeIf(String::isNotBlank) }
            ?.toSet()
            .orEmpty()
        return ProjectVisibilityFilter(
            hiddenMachineIds = hiddenMachines,
            hiddenAnchorKeys = hiddenProjects,
        )
    }

    fun saveVisibility(filter: ProjectVisibilityFilter) {
        val machines = filter.hiddenMachineIds.filterNot { it in ignoredMachineIds }
        val json = JsonObject(
            linkedMapOf(
                "hiddenMachineIds" to JsonArray(machines.map(::JsonString)),
                "hiddenAnchorKeys" to JsonArray(filter.hiddenAnchorKeys.map(::JsonString)),
            ),
        )
        storage.putString(KEY_VISIBILITY_JSON, JsonCodec.encode(json))
    }

    companion object {
        const val KEY_VISIBILITY_JSON = "project_visibility_json"

        fun forgetMachineVisibility(
            current: ProjectVisibilityFilter,
            machineId: String,
        ): ProjectVisibilityFilter =
            if (machineId in current.hiddenMachineIds) {
                current.copy(hiddenMachineIds = current.hiddenMachineIds - machineId)
            } else {
                current
            }
    }
}
