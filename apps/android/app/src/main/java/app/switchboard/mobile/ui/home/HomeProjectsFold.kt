package app.switchboard.mobile.ui.home

import app.switchboard.mobile.ui.connections.ConnectionsPresentation

/**
 * The fold of Home's whole Projects section (or Machines, without the project-anchored view).
 * Folded, Home shows only Recents. Kept per device, open by default.
 */
object HomeProjectsFold {
    /** Boolean key in the device's SharedPreferences; true means folded. */
    const val COLLAPSED_KEY = "home.projectsCollapsed"

    /** A missing or unreadable value means open. */
    fun expanded(storedCollapsed: Boolean?): Boolean = storedCollapsed != true

    /** The item count the header shows; null when there is nothing to count yet. */
    fun count(anchorReplacesMachines: Boolean, anchoredProjects: HomeAnchoredProjects, machines: ConnectionsPresentation): Int? =
        when {
            anchorReplacesMachines -> anchoredProjects.projects.size
            machines is ConnectionsPresentation.Content -> machines.rows.size
            else -> null
        }

    /** "PROJECTS 12" while folded, so the section still says what it holds. */
    fun label(base: String, expanded: Boolean, count: Int?): String =
        if (!expanded && count != null) "$base $count" else base

    fun stateDescription(expanded: Boolean): String = if (expanded) "Expanded" else "Collapsed"

    fun clickLabel(base: String, expanded: Boolean): String {
        val name = base.lowercase().replaceFirstChar { it.uppercase() }
        return if (expanded) "Collapse $name" else "Expand $name"
    }
}
