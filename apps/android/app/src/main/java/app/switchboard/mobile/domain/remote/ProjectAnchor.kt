package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.protocol.JsonValue

/**
 * Project anchor, folder linking, and sleep status (`alwaysOn`) rules ported
 * from `src/shared/project-anchor.ts`. Checked against the shared JSON fixture
 * `tests/fixtures/project-anchor-cases.json` in `ProjectAnchorFixturesTest`.
 */
enum class AlwaysOnOverride { AUTO, ALWAYS_ON, MAY_SLEEP }

enum class AnchorMachineStatus { CONNECTED, CONNECTING, OFFLINE, ERROR }

enum class ProjectLinkKind { MANUAL, SEPARATE, DISMISSED }

enum class AnchorMatchKind { GIT, FILE, MANUAL, SINGLE }

data class ProjectIdentity(
    val canonicalKey: String?,
    val originKey: String?,
    val anchorId: String?,
    val isGit: Boolean,
)

data class ProjectLinkRecord(
    val machineId: String,
    val projectPath: String,
    val anchorId: String,
    val linkKind: ProjectLinkKind,
    val updatedAt: Long,
)

data class AnchoredMachineInput(
    val machineId: String,
    val machineLabel: String,
    val isLocal: Boolean = false,
    val alwaysOn: Boolean,
    val status: AnchorMachineStatus,
)

data class AnchoredProjectMemberInput(
    val machineId: String,
    val projectPath: String,
    val name: String,
    val identity: ProjectIdentity? = null,
    val latestActivityAt: Long = 0L,
    val sessionCount: Int = 0,
)

data class AnchoredProjectMember(
    val machineId: String,
    val machineLabel: String,
    val projectPath: String,
    val name: String,
    val isGit: Boolean,
    val canonicalKey: String?,
    val originKey: String?,
    val anchorId: String?,
    val alwaysOn: Boolean,
    val status: AnchorMachineStatus,
    val keptSeparate: Boolean,
)

data class AnchoredProjectGroup(
    val anchorKey: String,
    val displayName: String,
    val matchKind: AnchorMatchKind,
    val canonicalKey: String?,
    val members: List<AnchoredProjectMember>,
    val latestActivityAt: Long,
    val awakeMachineIds: List<String>,
    val defaultNewChatMachineId: String?,
)

data class FolderLinkSuggestionMember(
    val machineId: String,
    val machineLabel: String,
    val projectPath: String,
    val name: String,
)

data class FolderLinkSuggestion(
    val id: String,
    val folderName: String,
    val members: List<FolderLinkSuggestionMember>,
)

data class AnchorGroupingResult(
    val groups: List<AnchoredProjectGroup>,
    val suggestions: List<FolderLinkSuggestion>,
)

enum class HiddenProjectReason { MACHINE, PROJECT }

data class ProjectVisibilityFilter(
    val hiddenMachineIds: Set<String> = emptySet(),
    val hiddenAnchorKeys: Set<String> = emptySet(),
)

data class HiddenProjectEntry(
    val group: AnchoredProjectGroup,
    val reason: HiddenProjectReason,
)

data class FilteredAnchoredProjects(
    val visibleGroups: List<AnchoredProjectGroup>,
    val hiddenGroups: List<HiddenProjectEntry>,
    val visibleSuggestions: List<FolderLinkSuggestion>,
    val hiddenProjectCount: Int,
    val hiddenMachineCount: Int,
)

data class ProjectMachineBadge(
    val count: Int,
    val labels: List<String>,
    val compactLabel: String,
    val tooltip: String,
)

enum class QuietMachineState { CONNECTED, CONNECTING, ASLEEP, OFFLINE }

data class QuietMachineEntry(
    val machineId: String,
    val machineLabel: String,
    val state: QuietMachineState,
)

data class QuietMachineSummary(
    val entries: List<QuietMachineEntry> = emptyList(),
    val asleepLabels: List<String> = emptyList(),
    val offlineLabels: List<String> = emptyList(),
    val connectingLabels: List<String> = emptyList(),
    val summaryLine: String? = null,
)

data class LinkSuggestionBanner(
    val primary: FolderLinkSuggestion,
    val extraCount: Int,
    val label: String,
)

object ProjectAnchor {
    const val CAPABILITY = "project_anchor_v1"

    private val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)

    fun resolveAlwaysOn(
        override: AlwaysOnOverride?,
        detectedOrReported: Boolean?,
        fallback: Boolean,
    ): Boolean = when (override) {
        AlwaysOnOverride.ALWAYS_ON -> true
        AlwaysOnOverride.MAY_SLEEP -> false
        AlwaysOnOverride.AUTO, null -> detectedOrReported ?: fallback
    }

    fun parseAnchorFile(content: String): String? {
        val trimmed = content.trim()
        return if (UUID_RE.matches(trimmed)) trimmed.lowercase() else null
    }

    fun decodeIdentity(value: JsonValue?): ProjectIdentity? {
        val obj = value as? JsonObject ?: return null
        val isGit = (obj.values["isGit"] as? JsonBoolean)?.value ?: return null
        val canonicalKey = (obj.values["canonicalKey"] as? JsonString)?.value?.trim()?.takeIf(String::isNotEmpty)
        val originKey = (obj.values["originKey"] as? JsonString)?.value?.trim()?.takeIf(String::isNotEmpty)
        val anchorId = (obj.values["anchorId"] as? JsonString)?.value?.let(::parseAnchorFile)
        return ProjectIdentity(
            canonicalKey = canonicalKey,
            originKey = originKey,
            anchorId = anchorId,
            isGit = isGit,
        )
    }

    private fun folderBasename(projectPath: String, fallbackName: String): String {
        val normalized = projectPath.replace('\\', '/').trimEnd('/')
        val last = normalized.substringAfterLast('/', normalized).trim()
        return if (last.isNotEmpty()) last else fallbackName.trim()
    }

    private data class MutableGroup(
        val anchorKey: String,
        val matchKind: AnchorMatchKind,
        val canonicalKey: String?,
        val members: MutableList<AnchoredProjectMember>,
        var latestActivityAt: Long,
    )

    private data class SuggestionCandidate(
        val member: AnchoredProjectMember,
        val basename: String,
    )

    fun group(
        machines: List<AnchoredMachineInput>,
        members: List<AnchoredProjectMemberInput>,
        links: List<ProjectLinkRecord>,
    ): AnchorGroupingResult {
        val machineById = LinkedHashMap<String, Pair<AnchoredMachineInput, Int>>()
        machines.forEachIndexed { index, machine ->
            machineById[machine.machineId] = machine to index
        }

        val linkByMember = HashMap<Pair<String, String>, ProjectLinkRecord>()
        for (link in links) {
            linkByMember[link.machineId to link.projectPath] = link
        }

        val groupMap = LinkedHashMap<String, MutableGroup>()
        val suggestionBuckets = LinkedHashMap<String, MutableList<SuggestionCandidate>>()

        for (input in members) {
            val machineEntry = machineById[input.machineId]
            val machineInfo = machineEntry?.first ?: AnchoredMachineInput(
                machineId = input.machineId,
                machineLabel = input.machineId,
                isLocal = input.machineId == "local",
                alwaysOn = true,
                status = AnchorMachineStatus.OFFLINE,
            )
            val id = input.identity
            val isGit = id?.isGit == true
            val canonicalKey = id?.canonicalKey?.trim()?.lowercase()?.takeIf(String::isNotEmpty)
            val originKey = id?.originKey?.trim()?.lowercase()?.takeIf(String::isNotEmpty)
            val fileAnchorId = id?.anchorId?.let(::parseAnchorFile)
            val link = linkByMember[input.machineId to input.projectPath]

            val anchorKey: String
            val matchKind: AnchorMatchKind
            var groupCanonicalKey: String? = null
            var keptSeparate = false

            when {
                link?.linkKind == ProjectLinkKind.SEPARATE -> {
                    anchorKey = "separate:${input.machineId}:${input.projectPath}"
                    matchKind = AnchorMatchKind.SINGLE
                    keptSeparate = true
                }
                link?.linkKind == ProjectLinkKind.MANUAL && link.anchorId.trim().isNotEmpty() -> {
                    anchorKey = "manual:${link.anchorId.trim()}"
                    matchKind = AnchorMatchKind.MANUAL
                }
                isGit && (canonicalKey != null || originKey != null) -> {
                    val repoKey = canonicalKey ?: originKey!!
                    anchorKey = "git:$repoKey"
                    matchKind = AnchorMatchKind.GIT
                    groupCanonicalKey = repoKey
                }
                !isGit && fileAnchorId != null -> {
                    anchorKey = "file:$fileAnchorId"
                    matchKind = AnchorMatchKind.FILE
                }
                else -> {
                    anchorKey = "single:${input.machineId}:${input.projectPath}"
                    matchKind = AnchorMatchKind.SINGLE
                }
            }

            val member = AnchoredProjectMember(
                machineId = input.machineId,
                machineLabel = machineInfo.machineLabel,
                projectPath = input.projectPath,
                name = input.name,
                isGit = isGit,
                canonicalKey = canonicalKey,
                originKey = originKey,
                anchorId = fileAnchorId,
                alwaysOn = machineInfo.alwaysOn,
                status = machineInfo.status,
                keptSeparate = keptSeparate,
            )

            val activity = input.latestActivityAt
            val existing = groupMap[anchorKey]
            if (existing != null) {
                existing.members.add(member)
                if (activity > existing.latestActivityAt) existing.latestActivityAt = activity
            } else {
                groupMap[anchorKey] = MutableGroup(
                    anchorKey = anchorKey,
                    matchKind = matchKind,
                    canonicalKey = groupCanonicalKey,
                    members = mutableListOf(member),
                    latestActivityAt = activity,
                )
            }

            if (!isGit && fileAnchorId == null && link == null) {
                val base = folderBasename(input.projectPath, input.name)
                val normalized = base.lowercase()
                if (normalized.isNotEmpty()) {
                    suggestionBuckets.getOrPut(normalized) { mutableListOf() }.add(SuggestionCandidate(member, base))
                }
            }
        }

        val memberComparator = Comparator<AnchoredProjectMember> { a, b ->
            val aEntry = machineById[a.machineId]
            val bEntry = machineById[b.machineId]
            val aLocal = if (aEntry?.first?.isLocal == true || a.machineId == "local") 0 else 1
            val bLocal = if (bEntry?.first?.isLocal == true || b.machineId == "local") 0 else 1
            if (aLocal != bLocal) return@Comparator aLocal.compareTo(bLocal)
            val aOrder = aEntry?.second ?: Int.MAX_VALUE
            val bOrder = bEntry?.second ?: Int.MAX_VALUE
            if (aOrder != bOrder) return@Comparator aOrder.compareTo(bOrder)
            val machineCmp = a.machineId.compareTo(b.machineId)
            if (machineCmp != 0) return@Comparator machineCmp
            a.projectPath.compareTo(b.projectPath)
        }

        val groups = groupMap.values.map { g ->
            g.members.sortWith(memberComparator)
            val awake = LinkedHashSet<String>()
            for (m in g.members) {
                if (m.status == AnchorMachineStatus.CONNECTED) awake.add(m.machineId)
            }
            val awakeList = awake.toList()
            AnchoredProjectGroup(
                anchorKey = g.anchorKey,
                displayName = g.members.first().name,
                matchKind = g.matchKind,
                canonicalKey = g.canonicalKey,
                members = g.members.toList(),
                latestActivityAt = g.latestActivityAt,
                awakeMachineIds = awakeList,
                defaultNewChatMachineId = awakeList.firstOrNull(),
            )
        }.sortedWith(
            compareByDescending<AnchoredProjectGroup> { it.latestActivityAt }
                .thenBy { it.displayName.lowercase() }
                .thenBy { it.anchorKey },
        )

        val suggestions = mutableListOf<FolderLinkSuggestion>()
        for ((normalized, entries) in suggestionBuckets) {
            val distinctMachines = entries.mapTo(HashSet()) { it.member.machineId }
            if (distinctMachines.size < 2) continue
            entries.sortWith { a, b -> memberComparator.compare(a.member, b.member) }
            suggestions.add(
                FolderLinkSuggestion(
                    id = "suggest:$normalized",
                    folderName = entries.first().basename,
                    members = entries.map { e ->
                        FolderLinkSuggestionMember(
                            machineId = e.member.machineId,
                            machineLabel = e.member.machineLabel,
                            projectPath = e.member.projectPath,
                            name = e.member.name,
                        )
                    },
                ),
            )
        }
        suggestions.sortBy { it.folderName.lowercase() }

        return AnchorGroupingResult(groups = groups, suggestions = suggestions)
    }

    /**
     * Apply per-client visibility preferences (`hiddenMachineIds` and
     * `hiddenAnchorKeys`) to a consolidated grouping result. Checked against
     * `tests/fixtures/project-visibility-cases.json`.
     */
    fun applyVisibility(
        result: AnchorGroupingResult,
        filter: ProjectVisibilityFilter,
    ): FilteredAnchoredProjects {
        val hiddenMachines = filter.hiddenMachineIds
        val hiddenAnchors = filter.hiddenAnchorKeys

        val visibleGroups = mutableListOf<AnchoredProjectGroup>()
        val hiddenGroups = mutableListOf<HiddenProjectEntry>()

        for (group in result.groups) {
            if (group.anchorKey in hiddenAnchors) {
                hiddenGroups.add(HiddenProjectEntry(group = group, reason = HiddenProjectReason.PROJECT))
                continue
            }
            val keptMembers = if (hiddenMachines.isEmpty()) {
                group.members
            } else {
                group.members.filterNot { it.machineId in hiddenMachines }
            }
            if (keptMembers.isEmpty()) {
                hiddenGroups.add(HiddenProjectEntry(group = group, reason = HiddenProjectReason.MACHINE))
                continue
            }
            if (keptMembers.size == group.members.size) {
                visibleGroups.add(group)
            } else {
                val awake = LinkedHashSet<String>()
                for (m in keptMembers) {
                    if (m.status == AnchorMachineStatus.CONNECTED) awake.add(m.machineId)
                }
                val awakeList = awake.toList()
                visibleGroups.add(
                    group.copy(
                        displayName = keptMembers.first().name,
                        members = keptMembers,
                        awakeMachineIds = awakeList,
                        defaultNewChatMachineId = awakeList.firstOrNull(),
                    ),
                )
            }
        }

        val visibleSuggestions = mutableListOf<FolderLinkSuggestion>()
        for (s in result.suggestions) {
            val kept = if (hiddenMachines.isEmpty()) {
                s.members
            } else {
                s.members.filterNot { it.machineId in hiddenMachines }
            }
            val distinctMachines = kept.mapTo(HashSet()) { it.machineId }
            if (distinctMachines.size >= 2) {
                visibleSuggestions.add(s.copy(members = kept))
            }
        }

        return FilteredAnchoredProjects(
            visibleGroups = visibleGroups,
            hiddenGroups = hiddenGroups,
            visibleSuggestions = visibleSuggestions,
            hiddenProjectCount = hiddenGroups.size,
            hiddenMachineCount = hiddenMachines.size,
        )
    }

    /** Short inline label for the hidden footer, or null when nothing is hidden. */
    fun hiddenSummaryLabel(hiddenProjectCount: Int, hiddenMachineCount: Int): String? {
        if (hiddenProjectCount <= 0 && hiddenMachineCount <= 0) return null
        if (hiddenProjectCount > 0 && hiddenMachineCount > 0) {
            val noun = if (hiddenMachineCount == 1) "machine" else "machines"
            return "$hiddenProjectCount hidden ($hiddenMachineCount $noun)"
        }
        val n = if (hiddenProjectCount > 0) hiddenProjectCount else hiddenMachineCount
        return "$n hidden"
    }

    /** True only when a consolidated project lives on more than one distinct machine. */
    fun projectSpansMultipleMachines(group: AnchoredProjectGroup): Boolean {
        val seen = HashSet<String>()
        for (member in group.members) {
            seen.add(member.machineId)
            if (seen.size > 1) return true
        }
        return false
    }

    /** Quiet machine badge for a project row; null for single-machine projects. */
    fun projectMachineBadge(group: AnchoredProjectGroup): ProjectMachineBadge? {
        val machineIds = LinkedHashSet<String>()
        val labels = ArrayList<String>()
        for (member in group.members) {
            if (!machineIds.add(member.machineId)) continue
            if (member.machineLabel !in labels) labels.add(member.machineLabel)
        }
        if (machineIds.size <= 1) return null
        return ProjectMachineBadge(
            count = machineIds.size,
            labels = labels,
            compactLabel = labels.joinToString(" · "),
            tooltip = "On ${labels.joinToString(", ")}",
        )
    }

    /** Quiet machine label for a chat row; shown only when the parent project spans multiple machines. */
    fun chatRowMachineBadge(group: AnchoredProjectGroup, machineLabel: String): String? =
        if (projectSpansMultipleMachines(group)) machineLabel else null

    /** Summarize non-local machines once per machine for a single quiet footer line. */
    fun summarizeQuietMachines(machines: List<AnchoredMachineInput>): QuietMachineSummary {
        val entries = ArrayList<QuietMachineEntry>()
        val asleepLabels = ArrayList<String>()
        val offlineLabels = ArrayList<String>()
        val connectingLabels = ArrayList<String>()

        for (m in machines) {
            if (m.isLocal) continue
            val state = when {
                m.status == AnchorMachineStatus.CONNECTED -> QuietMachineState.CONNECTED
                m.status == AnchorMachineStatus.CONNECTING -> {
                    connectingLabels.add(m.machineLabel)
                    QuietMachineState.CONNECTING
                }
                !m.alwaysOn -> {
                    asleepLabels.add(m.machineLabel)
                    QuietMachineState.ASLEEP
                }
                else -> {
                    offlineLabels.add(m.machineLabel)
                    QuietMachineState.OFFLINE
                }
            }
            entries.add(QuietMachineEntry(machineId = m.machineId, machineLabel = m.machineLabel, state = state))
        }

        val nonAwakeTotal = asleepLabels.size + offlineLabels.size + connectingLabels.size
        val summaryLine = if (nonAwakeTotal > 0) {
            val parts = ArrayList<String>()
            if (nonAwakeTotal <= 2) {
                if (asleepLabels.isNotEmpty()) parts.add("${asleepLabels.joinToString(", ")} asleep")
                if (offlineLabels.isNotEmpty()) parts.add("${offlineLabels.joinToString(", ")} offline")
                if (connectingLabels.isNotEmpty()) parts.add("${connectingLabels.joinToString(", ")} connecting")
            } else {
                if (asleepLabels.isNotEmpty()) parts.add("${asleepLabels.size} asleep")
                if (offlineLabels.isNotEmpty()) parts.add("${offlineLabels.size} offline")
                if (connectingLabels.isNotEmpty()) parts.add("${connectingLabels.size} connecting")
            }
            parts.joinToString(" · ")
        } else {
            null
        }

        return QuietMachineSummary(
            entries = entries,
            asleepLabels = asleepLabels,
            offlineLabels = offlineLabels,
            connectingLabels = connectingLabels,
            summaryLine = summaryLine,
        )
    }

    /** Collapse all pending folder-link suggestions into one single dismissible line. */
    fun summarizeLinkSuggestions(suggestions: List<FolderLinkSuggestion>): LinkSuggestionBanner? {
        val primary = suggestions.firstOrNull() ?: return null
        val extraCount = suggestions.size - 1
        val label = if (extraCount > 0) {
            "Link \"${primary.folderName}\"? (+$extraCount more)"
        } else {
            "Link \"${primary.folderName}\" (${primary.members.joinToString(" & ") { it.machineLabel }})?"
        }
        return LinkSuggestionBanner(primary = primary, extraCount = extraCount, label = label)
    }
}
