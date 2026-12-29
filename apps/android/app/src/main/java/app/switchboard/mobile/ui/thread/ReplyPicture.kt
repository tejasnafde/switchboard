package app.switchboard.mobile.ui.thread

import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.data.remote.ReplyImage
import app.switchboard.mobile.data.remote.ReplyImages
import app.switchboard.mobile.ui.theme.TextDim
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** The open chat's reply pictures; null outside a chat, and for a computer that cannot send them. */
internal val LocalReplyImages = compositionLocalOf<ReplyImages?> { null }

/** A picture file on the computer an agent put in its reply. A tap opens it, a hold quotes it. */
@Composable
internal fun ReplyPicture(images: ReplyImages, name: String, path: String) {
    var image by remember(images, path) { mutableStateOf(images.peek(path)?.let { ReplyImage(it) }) }
    var bitmap by remember(images, path) { mutableStateOf<ImageBitmap?>(null) }
    var open by remember { mutableStateOf(false) }
    // A lost connection is the usual reason, and nothing asks again by itself.
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(images, path, attempt) { image = images.load(name, path) }
    LaunchedEffect(image) {
        val url = image?.url ?: return@LaunchedEffect
        val decoded = withContext(Dispatchers.IO) { decodeThreadImage(url, maxDimension = 1024)?.asImageBitmap() }
        if (decoded == null) image = ReplyImage(null, ReplyImages.problemText(name, "not-image"))
        bitmap = decoded
    }
    val url = image?.url
    val shown = bitmap
    if (url == null || shown == null) {
        DisableSelection {
            Text(
                image?.let { if (it.canRetry) "${it.problem}. Tap to try again." else it.problem } ?: "Loading $name...",
                color = TextDim,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier
                    .clickable(enabled = image?.canRetry == true) {
                        image = null
                        attempt++
                    }
                    .padding(vertical = 8.dp),
            )
        }
        return
    }
    HoldablePart(HeldPart(name, imageUrl = url), onClick = { open = true }) {
        Image(
            bitmap = shown,
            contentDescription = name,
            contentScale = ContentScale.Fit,
            // As wide as the reply, but never larger than the picture itself or taller than 420.
            modifier = Modifier
                .widthIn(max = shown.width.dp)
                .heightIn(max = 420.dp)
                .aspectRatio(shown.width.toFloat() / shown.height)
                .clip(RoundedCornerShape(8.dp)),
        )
    }
    if (open) ThreadImageLightbox(url = url, onDismiss = { open = false })
}
