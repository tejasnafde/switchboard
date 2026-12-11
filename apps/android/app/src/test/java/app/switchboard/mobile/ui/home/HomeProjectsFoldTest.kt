package app.switchboard.mobile.ui.home

import app.switchboard.mobile.ui.connections.ConnectionsPresentation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Home's whole Projects section folds per device and is open by default. */
class HomeProjectsFoldTest {
    @Test
    fun opensByDefaultAndFoldsOnlyWhenStored() {
        assertTrue(HomeProjectsFold.expanded(null))
        assertTrue(HomeProjectsFold.expanded(false))
        assertFalse(HomeProjectsFold.expanded(true))
    }

    @Test
    fun showsTheCountOnlyWhileFolded() {
        assertEquals("PROJECTS", HomeProjectsFold.label("PROJECTS", expanded = true, count = 12))
        assertEquals("PROJECTS 12", HomeProjectsFold.label("PROJECTS", expanded = false, count = 12))
        assertEquals("MACHINES", HomeProjectsFold.label("MACHINES", expanded = false, count = null))
    }

    @Test
    fun countsProjectsWhenAnchoredAndMachinesOtherwise() {
        val anchored = HomeAnchoredProjects(enabled = true)
        val content = ConnectionsPresentation.Content(summary = "", rows = emptyList())
        assertEquals(0, HomeProjectsFold.count(true, anchored, ConnectionsPresentation.Loading))
        assertEquals(0, HomeProjectsFold.count(false, anchored, content))
        assertNull(HomeProjectsFold.count(false, anchored, ConnectionsPresentation.Loading))
    }

    @Test
    fun namesTheActionAndState() {
        assertEquals("Collapse Projects", HomeProjectsFold.clickLabel("PROJECTS", expanded = true))
        assertEquals("Expand Machines", HomeProjectsFold.clickLabel("MACHINES", expanded = false))
        assertEquals("Collapsed", HomeProjectsFold.stateDescription(false))
    }
}
