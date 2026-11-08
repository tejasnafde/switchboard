package app.switchboard.mobile.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.ui.theme.Accent

/** The unread count of a chat row, on Home and in a project chat list. */
@Composable
fun UnreadBadge(unread: Int, modifier: Modifier = Modifier, size: Dp = 24.dp) {
    val count = unread.coerceAtMost(99)
    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(Accent)
            .semantics { contentDescription = if (count == 1) "1 unread" else "$count unread" },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = count.toString(),
            color = MaterialTheme.colorScheme.onPrimary,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.clearAndSetSemantics {},
        )
    }
}
