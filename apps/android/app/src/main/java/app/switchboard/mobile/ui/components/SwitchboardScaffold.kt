package app.switchboard.mobile.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.ui.theme.SwitchboardDimensions
import java.text.BreakIterator

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SwitchboardScaffold(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    /** The title is about to change (a model is writing it), so it is shown faded. */
    titleDimmed: Boolean = false,
    /** Two lines for a screen whose title is a chat title, which is a sentence. */
    titleMaxLines: Int = 1,
    /** Makes the title block a button, for example to show the thread's usage. */
    onTitleClick: (() -> Unit)? = null,
    titleClickLabel: String? = null,
    navigationIcon: @Composable () -> Unit = {},
    actions: @Composable RowScope.() -> Unit = {},
    snackbarHostState: SnackbarHostState? = null,
    bottomBar: @Composable () -> Unit = {},
    content: @Composable (PaddingValues) -> Unit,
) {
    Scaffold(
        modifier = modifier,
        containerColor = MaterialTheme.colorScheme.background,
        contentColor = MaterialTheme.colorScheme.onBackground,
        topBar = {
            TopAppBar(
                expandedHeight = if (titleMaxLines > 1) tallTopBar() else TopAppBarDefaults.TopAppBarExpandedHeight,
                title = {
                    Column(
                        modifier = if (onTitleClick != null) {
                            Modifier
                                .heightIn(min = SwitchboardDimensions.minimumTouchTarget)
                                .clickable(role = Role.Button, onClickLabel = titleClickLabel, onClick = onTitleClick)
                        } else {
                            Modifier
                        },
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            text = title,
                            modifier = Modifier
                                .semantics { heading() }
                                .alpha(if (titleDimmed) DIMMED_TITLE_ALPHA else 1f),
                            // One long word would break in the middle on a second line.
                            maxLines = if (remember(title) { canWrap(title) }) titleMaxLines else 1,
                            overflow = TextOverflow.Ellipsis,
                            style = if (titleMaxLines > 1) {
                                MaterialTheme.typography.titleMedium
                            } else {
                                MaterialTheme.typography.titleLarge
                            },
                        )
                        subtitle?.let {
                            Text(
                                text = it,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                },
                navigationIcon = navigationIcon,
                actions = actions,
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background,
                    scrolledContainerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
        snackbarHost = {
            snackbarHostState?.let { SnackbarHost(hostState = it) }
        },
        bottomBar = bottomBar,
        content = content,
    )
}

@Composable
fun SwitchboardTopBarAction(
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    IconButton(
        onClick = onClick,
        modifier = modifier
            .size(SwitchboardDimensions.minimumTouchTarget)
            .semantics { this.contentDescription = contentDescription },
        content = content,
    )
}

/** The same fade the desktop sidebar gives a title a model is still writing. */
private const val DIMMED_TITLE_ALPHA = 0.55f

/** Room for a two-line title and its subtitle: 64 dp plus a line, and more when the user's text is larger. */
@Composable
private fun tallTopBar(): Dp = (86 * LocalDensity.current.fontScale.coerceIn(1f, 2f)).dp

/** True when [text] has a line break opportunity before its end. Chinese and Japanese have them without spaces. */
internal fun canWrap(text: String): Boolean {
    val breaks = BreakIterator.getLineInstance()
    breaks.setText(text)
    return breaks.next().let { it != BreakIterator.DONE && it < text.length }
}
