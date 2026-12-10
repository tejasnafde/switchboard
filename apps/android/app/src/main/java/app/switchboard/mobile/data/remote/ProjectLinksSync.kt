package app.switchboard.mobile.data.remote

import app.switchboard.mobile.domain.remote.AnchoredProjectMember
import app.switchboard.mobile.domain.remote.FolderLinkSuggestion
import app.switchboard.mobile.domain.remote.ProjectLinkKind
import app.switchboard.mobile.domain.remote.ProjectLinkRecord
import app.switchboard.mobile.domain.remote.RemoteOutcome
import app.switchboard.mobile.domain.remote.RemoteResponse
import app.switchboard.mobile.platform.protocol.RequestSubmission
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * RPC surface for a backend's `project_links` table (`ProjectLinkChannels`).
 * Implemented by [SwitchboardRemoteClient] and faked in unit tests.
 */
interface ProjectLinksRemote {
    fun listProjectLinks(callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit): RequestSubmission

    fun linkProjectFolders(
        folders: List<Pair<String, String>>,
        anchorId: String?,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission

    fun unlinkProjectFolder(
        machineId: String,
        projectPath: String,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission

    fun setProjectGroupingOverride(
        machineId: String,
        projectPath: String,
        override: String?,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission

    fun dismissProjectLinkSuggestion(
        folders: List<Pair<String, String>>,
        folderName: String,
        callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
    ): RequestSubmission
}

/**
 * Backend-synced holder for `project_links` across all paired machines.
 *
 * Links live in each owning backend's SQLite `project_links` table (keyed by
 * `machine_id = "local"` on that backend). Reading maps `"local"` rows to the
 * phone's `connectionId`; mutations write to the owning machine's backend over
 * the same channels the desktop uses so choices persist across restarts and
 * reach the desktop.
 */
class ProjectLinksSync(
    private val anchorIdFactory: () -> String = { UUID.randomUUID().toString().lowercase() },
) {
    private val _linksByConnection = MutableStateFlow<Map<String, List<ProjectLinkRecord>>>(emptyMap())
    val linksByConnection: StateFlow<Map<String, List<ProjectLinkRecord>>> = _linksByConnection.asStateFlow()

    fun allLinks(): List<ProjectLinkRecord> = _linksByConnection.value.values.flatten()

    fun refresh(connectionId: String, remote: ProjectLinksRemote) {
        remote.listProjectLinks { response ->
            val outcome = response.outcome as? RemoteOutcome.Success ?: return@listProjectLinks
            applyBackendLinks(connectionId, outcome.value)
        }
    }

    fun linkSuggestion(
        suggestion: FolderLinkSuggestion,
        remoteFor: (String) -> ProjectLinksRemote?,
    ) {
        val current = allLinks()
        val resolvedAnchor = suggestion.members.firstNotNullOfOrNull { m ->
            current.firstOrNull {
                it.machineId == m.machineId && it.projectPath == m.projectPath && it.linkKind == ProjectLinkKind.MANUAL && it.anchorId.isNotBlank()
            }?.anchorId
        } ?: anchorIdFactory()

        val byMachine = suggestion.members.groupBy({ it.machineId }, { it.projectPath })
        for ((machineId, paths) in byMachine) {
            val remote = remoteFor(machineId) ?: continue
            val folders = paths.distinct().map { LOCAL_MACHINE_ID to it }
            remote.linkProjectFolders(folders, resolvedAnchor) { response ->
                val outcome = response.outcome as? RemoteOutcome.Success ?: return@linkProjectFolders
                applyBackendLinks(machineId, outcome.value)
            }
        }
    }

    fun dismissSuggestion(
        suggestion: FolderLinkSuggestion,
        remoteFor: (String) -> ProjectLinksRemote?,
    ) {
        val byMachine = suggestion.members.groupBy({ it.machineId }, { it.projectPath })
        for ((machineId, paths) in byMachine) {
            val remote = remoteFor(machineId) ?: continue
            val folders = paths.distinct().map { LOCAL_MACHINE_ID to it }
            remote.dismissProjectLinkSuggestion(folders, suggestion.folderName) { response ->
                val outcome = response.outcome as? RemoteOutcome.Success ?: return@dismissProjectLinkSuggestion
                applyBackendLinks(machineId, outcome.value)
            }
        }
    }

    fun keepSeparate(
        member: AnchoredProjectMember,
        remoteFor: (String) -> ProjectLinksRemote?,
    ) {
        val remote = remoteFor(member.machineId) ?: return
        remote.setProjectGroupingOverride(LOCAL_MACHINE_ID, member.projectPath, OVERRIDE_SEPARATE) { response ->
            val outcome = response.outcome as? RemoteOutcome.Success ?: return@setProjectGroupingOverride
            applyBackendLinks(member.machineId, outcome.value)
        }
    }

    fun restoreGrouping(
        member: AnchoredProjectMember,
        remoteFor: (String) -> ProjectLinksRemote?,
    ) {
        val remote = remoteFor(member.machineId) ?: return
        remote.setProjectGroupingOverride(LOCAL_MACHINE_ID, member.projectPath, null) { response ->
            val outcome = response.outcome as? RemoteOutcome.Success ?: return@setProjectGroupingOverride
            applyBackendLinks(member.machineId, outcome.value)
        }
    }

    fun unlinkMember(
        member: AnchoredProjectMember,
        remoteFor: (String) -> ProjectLinksRemote?,
    ) {
        val target = allLinks().firstOrNull {
            it.machineId == member.machineId && it.projectPath == member.projectPath
        }
        val remote = remoteFor(member.machineId)
        remote?.unlinkProjectFolder(LOCAL_MACHINE_ID, member.projectPath) { response ->
            val outcome = response.outcome as? RemoteOutcome.Success ?: return@unlinkProjectFolder
            applyBackendLinks(member.machineId, outcome.value)
            if (target?.linkKind == ProjectLinkKind.MANUAL && target.anchorId.isNotBlank()) {
                val remaining = allLinks().filter {
                    it.linkKind == ProjectLinkKind.MANUAL && it.anchorId == target.anchorId
                }
                if (remaining.size == 1) {
                    val lone = remaining.first()
                    remoteFor(lone.machineId)?.unlinkProjectFolder(LOCAL_MACHINE_ID, lone.projectPath) { loneResp ->
                        val loneOutcome = loneResp.outcome as? RemoteOutcome.Success ?: return@unlinkProjectFolder
                        applyBackendLinks(lone.machineId, loneOutcome.value)
                    }
                }
            }
        }
    }

    fun forgetMachine(connectionId: String) {
        _linksByConnection.update { current ->
            if (connectionId !in current) current else current - connectionId
        }
    }

    private fun applyBackendLinks(connectionId: String, backendRows: List<ProjectLinkRecord>) {
        val mapped = backendRows
            .filter { it.machineId == LOCAL_MACHINE_ID }
            .map { it.copy(machineId = connectionId) }
        _linksByConnection.update { current -> current + (connectionId to mapped) }
    }

    companion object {
        const val LOCAL_MACHINE_ID = "local"
        private const val OVERRIDE_SEPARATE = "separate"
    }
}
