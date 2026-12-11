package app.switchboard.mobile.domain.remote

import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonBoolean
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonNumber
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Runs tests/fixtures/project-anchor-cases.json, the same vectors checked by desktop vitest and Expo jest. */
class ProjectAnchorFixturesTest {
    @Test
    fun everyFixtureCaseMatchesTheSharedRule() {
        val cases = (loadFixture() as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            val id = case.str("id")!!
            val machines = (case.values.getValue("machines") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                AnchoredMachineInput(
                    machineId = obj.str("machineId")!!,
                    machineLabel = obj.str("machineLabel")!!,
                    isLocal = (obj.values["isLocal"] as? JsonBoolean)?.value == true,
                    alwaysOn = obj.bool("alwaysOn"),
                    status = AnchorMachineStatus.valueOf(obj.str("status")!!.uppercase()),
                )
            }
            val members = (case.values.getValue("members") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                AnchoredProjectMemberInput(
                    machineId = obj.str("machineId")!!,
                    projectPath = obj.str("projectPath")!!,
                    name = obj.str("name")!!,
                    identity = ProjectAnchor.decodeIdentity(obj.values["identity"]),
                    latestActivityAt = (obj.values["latestActivityAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                )
            }
            val links = (case.values.getValue("links") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                ProjectLinkRecord(
                    machineId = obj.str("machineId")!!,
                    projectPath = obj.str("projectPath")!!,
                    anchorId = obj.str("anchorId") ?: "",
                    linkKind = ProjectLinkKind.valueOf(obj.str("linkKind")!!.uppercase()),
                    updatedAt = (obj.values["updatedAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                )
            }
            val expected = case.values.getValue("expected") as JsonObject
            val expectedGroups = (expected.values.getValue("groups") as JsonArray).values.map { it as JsonObject }
            val expectedSuggestions = (expected.values.getValue("suggestions") as JsonArray).values.map { it as JsonObject }

            val actual = ProjectAnchor.group(machines, members, links)
            assertEquals("$id: group count", expectedGroups.size, actual.groups.size)
            for (i in expectedGroups.indices) {
                val exp = expectedGroups[i]
                val act = actual.groups[i]
                assertEquals("$id group[$i] anchorKey", exp.str("anchorKey"), act.anchorKey)
                assertEquals("$id group[$i] displayName", exp.str("displayName"), act.displayName)
                assertEquals("$id group[$i] matchKind", exp.str("matchKind"), act.matchKind.name.lowercase())
                assertEquals("$id group[$i] canonicalKey", exp.str("canonicalKey"), act.canonicalKey)
                assertEquals(
                    "$id group[$i] memberKeys",
                    exp.strList("memberKeys"),
                    act.members.map { "${it.machineId}:${it.projectPath}" },
                )
                assertEquals(
                    "$id group[$i] latestActivityAt",
                    (exp.values["latestActivityAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                    act.latestActivityAt,
                )
                assertEquals("$id group[$i] awakeMachineIds", exp.strList("awakeMachineIds"), act.awakeMachineIds)
                assertEquals(
                    "$id group[$i] defaultNewChatMachineId",
                    exp.str("defaultNewChatMachineId"),
                    act.defaultNewChatMachineId,
                )
            }

            assertEquals("$id: suggestion count", expectedSuggestions.size, actual.suggestions.size)
            for (i in expectedSuggestions.indices) {
                val exp = expectedSuggestions[i]
                val act = actual.suggestions[i]
                assertEquals("$id suggestion[$i] id", exp.str("id"), act.id)
                assertEquals("$id suggestion[$i] folderName", exp.str("folderName"), act.folderName)
                assertEquals(
                    "$id suggestion[$i] memberKeys",
                    exp.strList("memberKeys"),
                    act.members.map { "${it.machineId}:${it.projectPath}" },
                )
            }
        }
    }

    @Test
    fun everyVisibilityFixtureCaseMatchesTheSharedRule() {
        val cases = (loadFixture("tests/fixtures/project-visibility-cases.json") as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            val id = case.str("id")!!
            val machines = (case.values.getValue("machines") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                AnchoredMachineInput(
                    machineId = obj.str("machineId")!!,
                    machineLabel = obj.str("machineLabel")!!,
                    isLocal = (obj.values["isLocal"] as? JsonBoolean)?.value == true,
                    alwaysOn = obj.bool("alwaysOn"),
                    status = AnchorMachineStatus.valueOf(obj.str("status")!!.uppercase()),
                )
            }
            val members = (case.values.getValue("members") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                AnchoredProjectMemberInput(
                    machineId = obj.str("machineId")!!,
                    projectPath = obj.str("projectPath")!!,
                    name = obj.str("name")!!,
                    identity = ProjectAnchor.decodeIdentity(obj.values["identity"]),
                    latestActivityAt = (obj.values["latestActivityAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                )
            }
            val links = (case.values.getValue("links") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                ProjectLinkRecord(
                    machineId = obj.str("machineId")!!,
                    projectPath = obj.str("projectPath")!!,
                    anchorId = obj.str("anchorId") ?: "",
                    linkKind = ProjectLinkKind.valueOf(obj.str("linkKind")!!.uppercase()),
                    updatedAt = (obj.values["updatedAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                )
            }
            val filterObj = case.values.getValue("filter") as JsonObject
            val filter = ProjectVisibilityFilter(
                hiddenMachineIds = filterObj.strList("hiddenMachineIds").toSet(),
                hiddenAnchorKeys = filterObj.strList("hiddenAnchorKeys").toSet(),
            )
            val expected = case.values.getValue("expected") as JsonObject
            val expectedVisibleMemberKeys = expected.values.getValue("visibleMemberKeysByAnchor") as JsonObject
            val expectedHidden = (expected.values.getValue("hiddenEntries") as JsonArray).values.map { it as JsonObject }

            val grouped = ProjectAnchor.group(machines, members, links)
            val actual = ProjectAnchor.applyVisibility(grouped, filter)

            assertEquals("$id: visibleAnchorKeys", expected.strList("visibleAnchorKeys"), actual.visibleGroups.map { it.anchorKey })
            for (group in actual.visibleGroups) {
                assertEquals(
                    "$id visibleMemberKeys[${group.anchorKey}]",
                    expectedVisibleMemberKeys.strList(group.anchorKey),
                    group.members.map { "${it.machineId}:${it.projectPath}" },
                )
            }

            assertEquals("$id: hiddenEntries count", expectedHidden.size, actual.hiddenGroups.size)
            for (i in expectedHidden.indices) {
                val exp = expectedHidden[i]
                val act = actual.hiddenGroups[i]
                assertEquals("$id hidden[$i] anchorKey", exp.str("anchorKey"), act.group.anchorKey)
                assertEquals("$id hidden[$i] reason", exp.str("reason"), act.reason.name.lowercase())
            }

            assertEquals("$id: visibleSuggestionIds", expected.strList("visibleSuggestionIds"), actual.visibleSuggestions.map { it.id })
            assertEquals(
                "$id: hiddenProjectCount",
                (expected.values.getValue("hiddenProjectCount") as JsonNumber).source.toInt(),
                actual.hiddenProjectCount,
            )
            assertEquals(
                "$id: hiddenMachineCount",
                (expected.values.getValue("hiddenMachineCount") as JsonNumber).source.toInt(),
                actual.hiddenMachineCount,
            )
            assertEquals(
                "$id: hiddenSummary",
                expected.str("hiddenSummary"),
                ProjectAnchor.hiddenSummaryLabel(actual.hiddenProjectCount, actual.hiddenMachineCount),
            )
        }
    }

    @Test
    fun everyPresentationFixtureCaseMatchesTheSharedRule() {
        val cases = (loadFixture("tests/fixtures/project-anchor-presentation-cases.json") as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            val id = case.str("id")!!
            val machines = (case.values.getValue("machines") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                AnchoredMachineInput(
                    machineId = obj.str("machineId")!!,
                    machineLabel = obj.str("machineLabel")!!,
                    isLocal = (obj.values["isLocal"] as? JsonBoolean)?.value == true,
                    alwaysOn = obj.bool("alwaysOn"),
                    status = AnchorMachineStatus.valueOf(obj.str("status")!!.uppercase()),
                )
            }
            val members = (case.values.getValue("members") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                AnchoredProjectMemberInput(
                    machineId = obj.str("machineId")!!,
                    projectPath = obj.str("projectPath")!!,
                    name = obj.str("name")!!,
                    identity = ProjectAnchor.decodeIdentity(obj.values["identity"]),
                    latestActivityAt = (obj.values["latestActivityAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                )
            }
            val links = (case.values.getValue("links") as JsonArray).values.map { raw ->
                val obj = raw as JsonObject
                ProjectLinkRecord(
                    machineId = obj.str("machineId")!!,
                    projectPath = obj.str("projectPath")!!,
                    anchorId = obj.str("anchorId") ?: "",
                    linkKind = ProjectLinkKind.valueOf(obj.str("linkKind")!!.uppercase()),
                    updatedAt = (obj.values["updatedAt"] as? JsonNumber)?.source?.toLong() ?: 0L,
                )
            }
            val expected = case.values.getValue("expected") as JsonObject
            val expectedProjectBadges = expected.values.getValue("projectBadges") as JsonObject
            val expectedChatBadges = expected.values.getValue("chatBadges") as JsonObject
            val expectedQuiet = expected.values.getValue("quietMachines") as JsonObject
            val expectedBanner = expected.values["suggestionBanner"] as? JsonObject

            val grouped = ProjectAnchor.group(machines, members, links)

            for (group in grouped.groups) {
                val badge = ProjectAnchor.projectMachineBadge(group)
                val expBadge = expectedProjectBadges.values[group.anchorKey] as? JsonObject
                if (expBadge == null) {
                    assertEquals("$id projectBadge[${group.anchorKey}]", null, badge)
                } else {
                    assertEquals("$id projectBadge count", (expBadge.values.getValue("count") as JsonNumber).source.toInt(), badge?.count)
                    assertEquals("$id projectBadge labels", expBadge.strList("labels"), badge?.labels)
                    assertEquals("$id projectBadge compactLabel", expBadge.str("compactLabel"), badge?.compactLabel)
                    assertEquals("$id projectBadge tooltip", expBadge.str("tooltip"), badge?.tooltip)
                }

                val expChats = expectedChatBadges.values.getValue(group.anchorKey) as JsonObject
                for (member in group.members) {
                    assertEquals(
                        "$id chatBadge[${group.anchorKey}][${member.machineId}]",
                        expChats.str(member.machineId),
                        ProjectAnchor.chatRowMachineBadge(group, member.machineLabel),
                    )
                }
            }

            val quiet = ProjectAnchor.summarizeQuietMachines(machines)
            assertEquals("$id quietMachines asleepLabels", expectedQuiet.strList("asleepLabels"), quiet.asleepLabels)
            assertEquals("$id quietMachines offlineLabels", expectedQuiet.strList("offlineLabels"), quiet.offlineLabels)
            assertEquals("$id quietMachines connectingLabels", expectedQuiet.strList("connectingLabels"), quiet.connectingLabels)
            assertEquals("$id quietMachines summaryLine", expectedQuiet.str("summaryLine"), quiet.summaryLine)

            val banner = ProjectAnchor.summarizeLinkSuggestions(grouped.suggestions)
            if (expectedBanner == null) {
                assertEquals("$id suggestionBanner", null, banner)
            } else {
                assertEquals("$id suggestionBanner primaryId", expectedBanner.str("primaryId"), banner?.primary?.id)
                assertEquals(
                    "$id suggestionBanner extraCount",
                    (expectedBanner.values.getValue("extraCount") as JsonNumber).source.toInt(),
                    banner?.extraCount,
                )
                assertEquals("$id suggestionBanner label", expectedBanner.str("label"), banner?.label)
            }
        }
    }

    private fun JsonObject.str(key: String) = (values[key] as? JsonString)?.value

    private fun JsonObject.bool(key: String) = (values.getValue(key) as JsonBoolean).value

    private fun JsonObject.strList(key: String): List<String> =
        (values.getValue(key) as JsonArray).values.map { (it as JsonString).value }

    private fun loadFixture(relativePath: String = "tests/fixtures/project-anchor-cases.json") = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve(relativePath) }
                    .firstOrNull(Files::exists)
                    ?: error("Missing $relativePath"),
            ),
            Charsets.UTF_8,
        ),
    )
}
