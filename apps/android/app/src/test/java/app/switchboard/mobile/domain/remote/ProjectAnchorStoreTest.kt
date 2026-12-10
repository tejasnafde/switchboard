package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.data.remote.ProjectLinksRemote
import app.switchboard.mobile.data.remote.ProjectLinksSync
import app.switchboard.mobile.platform.protocol.RequestSubmission
import app.switchboard.mobile.platform.protocol.TransportScope
import org.junit.Assert.assertEquals
import org.junit.Test

class ProjectAnchorStoreTest {
    private class FakeStorage : ProjectAnchorStorage {
        val data = LinkedHashMap<String, String>()

        override fun getString(key: String): String? = data[key]

        override fun putString(key: String, value: String) {
            data[key] = value
        }
    }

    private class FakeBackendProjectLinks(private val connectionId: String) : ProjectLinksRemote {
        private val rows = LinkedHashMap<Pair<String, String>, ProjectLinkRecord>()

        fun snapshot(): List<ProjectLinkRecord> = rows.values.toList()

        private fun ok(op: String, value: List<ProjectLinkRecord>, callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit): RequestSubmission {
            callback(RemoteResponse(RemoteRequestKey(connectionId, 1, op), RemoteOutcome.Success(value)))
            return RequestSubmission.Accepted(1L, TransportScope("dev-1", connectionId, 1L))
        }

        override fun listProjectLinks(callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit): RequestSubmission =
            ok("projects:list-links", snapshot(), callback)

        override fun linkProjectFolders(
            folders: List<Pair<String, String>>,
            anchorId: String?,
            callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
        ): RequestSubmission {
            val resolved = anchorId?.takeIf(String::isNotBlank) ?: "server-anchor"
            for ((machineId, path) in folders) {
                rows[machineId to path] = ProjectLinkRecord(machineId, path, resolved, ProjectLinkKind.MANUAL, 100L)
            }
            return ok("projects:link-folder", snapshot(), callback)
        }

        override fun unlinkProjectFolder(
            machineId: String,
            projectPath: String,
            callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
        ): RequestSubmission {
            rows.remove(machineId to projectPath)
            return ok("projects:unlink-folder", snapshot(), callback)
        }

        override fun setProjectGroupingOverride(
            machineId: String,
            projectPath: String,
            override: String?,
            callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
        ): RequestSubmission {
            if (override == null) {
                rows.remove(machineId to projectPath)
            } else {
                rows[machineId to projectPath] = ProjectLinkRecord(machineId, projectPath, "", ProjectLinkKind.SEPARATE, 200L)
            }
            return ok("projects:set-grouping-override", snapshot(), callback)
        }

        override fun dismissProjectLinkSuggestion(
            folders: List<Pair<String, String>>,
            folderName: String,
            callback: (RemoteResponse<List<ProjectLinkRecord>>) -> Unit,
        ): RequestSubmission {
            for ((machineId, path) in folders) {
                rows[machineId to path] = ProjectLinkRecord(
                    machineId,
                    path,
                    folderName.lowercase(),
                    ProjectLinkKind.DISMISSED,
                    300L,
                )
            }
            return ok("projects:dismiss-link-suggestion", snapshot(), callback)
        }
    }

    @Test
    fun visibilityPersistsInSharedPreferencesAcrossRestartWithoutDemoMachine() {
        val storage = FakeStorage()
        val firstRun = ProjectAnchorStore(storage, ignoredMachineIds = setOf("demo"))
        firstRun.saveVisibility(
            ProjectVisibilityFilter(
                hiddenMachineIds = setOf("mac", "demo"),
                hiddenAnchorKeys = setOf("git:github.com/work/api"),
            ),
        )

        val secondRun = ProjectAnchorStore(storage, ignoredMachineIds = setOf("demo"))
        val reloaded = secondRun.loadVisibility()
        assertEquals(setOf("mac"), reloaded.hiddenMachineIds)
        assertEquals(setOf("git:github.com/work/api"), reloaded.hiddenAnchorKeys)

        val afterForget = ProjectAnchorStore.forgetMachineVisibility(reloaded, "mac")
        assertEquals(emptySet<String>(), afterForget.hiddenMachineIds)
        assertEquals(setOf("git:github.com/work/api"), afterForget.hiddenAnchorKeys)
    }

    @Test
    fun malformedVisibilityJsonFallsBackToEmptyWithoutThrowing() {
        val storage = FakeStorage()
        storage.putString(ProjectAnchorStore.KEY_VISIBILITY_JSON, "{not-valid")
        assertEquals(ProjectVisibilityFilter(), ProjectAnchorStore(storage).loadVisibility())
    }

    @Test
    fun projectLinksSyncReadsAndWritesThroughOwningBackendsAndSurvivesRestart() {
        val macBackend = FakeBackendProjectLinks("mac")
        val vmBackend = FakeBackendProjectLinks("vm")
        val remotes = mapOf("mac" to macBackend, "vm" to vmBackend)
        val sync = ProjectLinksSync()

        val suggestion = FolderLinkSuggestion(
            id = "suggest:notes",
            folderName = "notes",
            members = listOf(
                FolderLinkSuggestionMember("mac", "Mac", "/Users/me/notes", "notes"),
                FolderLinkSuggestionMember("vm", "VM", "/home/me/notes", "notes"),
            ),
        )
        val dismissed = FolderLinkSuggestion(
            id = "suggest:scratch",
            folderName = "Scratch",
            members = listOf(
                FolderLinkSuggestionMember("mac", "Mac", "/Users/me/scratch", "Scratch"),
                FolderLinkSuggestionMember("vm", "VM", "/home/me/scratch", "Scratch"),
            ),
        )
        val vmRepo = AnchoredProjectMember(
            machineId = "vm",
            machineLabel = "VM",
            projectPath = "/home/me/repo",
            name = "repo",
            isGit = true,
            canonicalKey = "github.com/org/repo",
            originKey = "github.com/org/repo",
            anchorId = null,
            alwaysOn = true,
            status = AnchorMachineStatus.CONNECTED,
            keptSeparate = false,
        )

        sync.linkSuggestion(suggestion, remotes::get)
        sync.dismissSuggestion(dismissed, remotes::get)
        sync.keepSeparate(vmRepo, remotes::get)

        val generatedAnchorId = macBackend.snapshot().first { it.linkKind == ProjectLinkKind.MANUAL }.anchorId
        assertEquals(generatedAnchorId, ProjectAnchor.parseAnchorFile(generatedAnchorId))

        // Verify writes landed on each owning backend under machine_id = "local".
        assertEquals(
            setOf("local:/Users/me/notes:manual:$generatedAnchorId", "local:/Users/me/scratch:dismissed:scratch"),
            macBackend.snapshot().map { "${it.machineId}:${it.projectPath}:${it.linkKind.name.lowercase()}:${it.anchorId}" }.toSet(),
        )
        assertEquals(
            setOf(
                "local:/home/me/notes:manual:$generatedAnchorId",
                "local:/home/me/scratch:dismissed:scratch",
                "local:/home/me/repo:separate:",
            ),
            vmBackend.snapshot().map { "${it.machineId}:${it.projectPath}:${it.linkKind.name.lowercase()}:${it.anchorId}" }.toSet(),
        )

        // Simulate Android app restart: fresh ProjectLinksSync reads from each backend.
        val afterRestart = ProjectLinksSync()
        afterRestart.refresh("mac", macBackend)
        afterRestart.refresh("vm", vmBackend)
        val reloaded = afterRestart.allLinks()
        assertEquals(5, reloaded.size)
        assertEquals(
            setOf("mac:/Users/me/notes", "vm:/home/me/notes"),
            reloaded.filter { it.linkKind == ProjectLinkKind.MANUAL && it.anchorId == generatedAnchorId }
                .map { "${it.machineId}:${it.projectPath}" }
                .toSet(),
        )
        assertEquals(
            setOf("mac:/Users/me/scratch", "vm:/home/me/scratch"),
            reloaded.filter { it.linkKind == ProjectLinkKind.DISMISSED }
                .map { "${it.machineId}:${it.projectPath}" }
                .toSet(),
        )
        assertEquals(
            listOf(ProjectLinkRecord("vm", "/home/me/repo", "", ProjectLinkKind.SEPARATE, 200L)),
            reloaded.filter { it.linkKind == ProjectLinkKind.SEPARATE },
        )

        // Unlinking one side of a 2-machine manual link cleans up the lone partner on the other backend.
        val vmNotes = AnchoredProjectMember(
            machineId = "vm",
            machineLabel = "VM",
            projectPath = "/home/me/notes",
            name = "notes",
            isGit = false,
            canonicalKey = null,
            originKey = null,
            anchorId = null,
            alwaysOn = true,
            status = AnchorMachineStatus.CONNECTED,
            keptSeparate = false,
        )
        afterRestart.unlinkMember(vmNotes, remotes::get)
        assertEquals(0, macBackend.snapshot().count { it.linkKind == ProjectLinkKind.MANUAL })
        assertEquals(0, vmBackend.snapshot().count { it.linkKind == ProjectLinkKind.MANUAL })

        // Restoring grouping removes the Keep separate row on the owning backend.
        afterRestart.restoreGrouping(vmRepo, remotes::get)
        assertEquals(0, vmBackend.snapshot().count { it.linkKind == ProjectLinkKind.SEPARATE })
    }
}
