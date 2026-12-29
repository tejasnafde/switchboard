package app.switchboard.mobile.ui.thread

import android.content.ClipData
import android.content.Context
import android.graphics.BitmapFactory
import android.util.Base64
import android.util.Log
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.contextmenu.builder.item
import androidx.compose.foundation.text.contextmenu.data.TextContextMenuItem
import androidx.compose.foundation.text.contextmenu.data.TextContextMenuKeys
import androidx.compose.foundation.text.contextmenu.data.TextContextMenuSession
import androidx.compose.foundation.text.contextmenu.modifier.appendTextContextMenuComponents
import androidx.compose.foundation.text.contextmenu.modifier.filterTextContextMenuComponents
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToDownIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import androidx.core.content.FileProvider
import app.switchboard.mobile.domain.composer.ComposerImageSource
import app.switchboard.mobile.platform.share.ShareImage
import app.switchboard.mobile.ui.theme.Accent
import app.switchboard.mobile.ui.theme.Outline
import app.switchboard.mobile.ui.theme.SurfaceRaised
import app.switchboard.mobile.ui.theme.TextPrimary
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val TAG = "MessageHold"

/** What a hold in a chat can do; [onQuote] and [onAttach] are null in a read-only chat. */
internal class HoldActions(
    val onQuote: ((MessageTarget, String) -> Unit)?,
    val onAttach: ((ComposerImageSource) -> Unit)?,
    val onFork: (String) -> Unit,
)

internal val LocalHoldActions = compositionLocalOf<HoldActions?> { null }

/** The message around the content; null where a hold does nothing (a review, a plan card). */
internal val LocalMessageHold = compositionLocalOf<MessageHold?> { null }

/** One message's hold. A hold on its words or on a block is theirs; anywhere else picks the whole message. */
internal class MessageHold(val actions: HoldActions) {
    lateinit var target: MessageTarget
    lateinit var onWhole: () -> Unit

    /** Whether the touch that is down now started on words or a block. */
    var claimed = false

    val quote: ((String) -> Unit)? get() = actions.onQuote?.let { quote -> { text -> quote(target, text) } }
    val fork: (() -> Unit)? get() = target.messageId?.let { id -> { actions.onFork(id) } }
}

@Composable
internal fun rememberMessageHold(target: MessageTarget, onWhole: () -> Unit): MessageHold? {
    val actions = LocalHoldActions.current ?: return null
    return remember(actions) { MessageHold(actions) }.also {
        it.target = target
        it.onWhole = onWhole
    }
}

/** Runs [onDown] for each new touch: a parent's Initial pass comes before a child's Main pass. */
private fun Modifier.onTouchDown(key: Any?, pass: PointerEventPass, onDown: () -> Unit): Modifier =
    pointerInput(key) {
        awaitPointerEventScope {
            while (true) {
                if (awaitPointerEvent(pass).changes.any { it.changedToDownIgnoreConsumed() }) onDown()
            }
        }
    }

/** The row of a message: a hold no words and no block took opens the whole message's actions. */
internal fun Modifier.wholeMessageHold(hold: MessageHold?, onWhole: () -> Unit): Modifier =
    onTouchDown(hold, PointerEventPass.Initial) { hold?.claimed = false }
        .combinedClickable(
            onClick = {},
            onLongClickLabel = "Message actions",
            onLongClick = { if (hold?.claimed != true) onWhole() },
        )

/** Marks words that a hold selects. */
@Composable
internal fun Modifier.selectableWords(): Modifier {
    val hold = LocalMessageHold.current ?: return this
    return onTouchDown(hold, PointerEventPass.Main) { hold.claimed = true }
}

/** Keeps the text of one copy, so Quote can take the selection Compose only gives to Copy. */
private class SelectionClipboard(private val real: Clipboard) : Clipboard by real {
    private var taking: ((String) -> Unit)? = null

    override suspend fun setClipEntry(clipEntry: ClipEntry?) {
        val take = taking ?: return real.setClipEntry(clipEntry)
        clipEntry?.clipData?.getItemAt(0)?.text?.let { take(it.toString()) }
    }

    /** The selection's copy runs undispatched, so the text is here when [copy] returns. */
    fun take(copy: () -> Unit): String? {
        var text: String? = null
        taking = { text = it }
        try {
            copy()
        } finally {
            taking = null
        }
        return text
    }
}

private enum class HoldMenuKey { QUOTE, COPY, WHOLE, FORK }

/**
 * A message's words, selectable where they are, across paragraphs. The phone's
 * own text menu offers Quote, Copy, Whole message and Fork; blocks inside
 * ([HoldablePart]) are not part of a selection.
 */
@Composable
internal fun SelectableMessage(hold: MessageHold?, content: @Composable () -> Unit) {
    if (hold == null) {
        content()
        return
    }
    val real = LocalClipboard.current
    val clipboard = remember(real) { SelectionClipboard(real) }
    val copyLabel = stringResource(android.R.string.copy)
    val menu = remember(hold, clipboard, copyLabel) {
        var copy: TextContextMenuItem? = null
        fun TextContextMenuSession.copySelection() = copy?.let { with(it) { onClick() } } ?: Unit
        Modifier
            .appendTextContextMenuComponents {
                if (hold.quote != null) {
                    item(HoldMenuKey.QUOTE, "Quote") {
                        val selected = clipboard.take { copySelection() }
                        close()
                        if (!selected.isNullOrBlank()) hold.quote?.invoke(selected)
                    }
                }
                item(HoldMenuKey.COPY, copyLabel) { copySelection() }
                item(HoldMenuKey.WHOLE, "Whole message") {
                    close()
                    hold.onWhole()
                }
                hold.fork?.let { fork ->
                    item(HoldMenuKey.FORK, "Fork") {
                        close()
                        fork()
                    }
                }
            }
            // Compose lists its own Copy and Select all first, which pushes Quote out of the short menu.
            .filterTextContextMenuComponents { component ->
                if (component.key == TextContextMenuKeys.CopyKey) copy = component as? TextContextMenuItem
                component.key != TextContextMenuKeys.CopyKey && component.key != TextContextMenuKeys.SelectAllKey
            }
    }
    CompositionLocalProvider(LocalMessageHold provides hold, LocalClipboard provides clipboard) {
        SelectionContainer(menu, content)
    }
}

/** A block a hold picks as one: [name] is its chip, [source] what the agent reads, [imageUrl] a picture to attach. */
internal data class HeldPart(val name: String, val source: String? = null, val imageUrl: String? = null) {
    val quoteText: String get() = if (source == null) name else "$name\n\n$source"

    companion object {
        private fun count(name: String, count: Int, unit: String) = "$name, $count $unit${if (count == 1) "" else "s"}"

        fun table(table: RichTextBlock.Table) = HeldPart(count("Table", table.rows.size, "row"), table.source)
        fun code(code: RichTextBlock.Code) =
            HeldPart(count("Code", code.text.lines().size, "line"), fenced(code.language.orEmpty(), code.text))

        /** [source] in a fence longer than any run of backticks in it. */
        fun fenced(language: String, source: String): String {
            val longest = Regex("`+").findAll(source).maxOfOrNull { it.value.length } ?: 0
            val fence = "`".repeat(maxOf(3, longest + 1))
            return "$fence$language\n$source\n$fence"
        }
    }
}

/**
 * A block a hold picks as one, outlined while its actions show. [content] gets
 * the hold itself, for a view inside that takes the touches (a WebView).
 */
@Composable
internal fun HoldablePart(
    part: HeldPart,
    modifier: Modifier = Modifier,
    onClick: () -> Unit = {},
    content: @Composable (onHold: (() -> Unit)?) -> Unit,
) {
    val hold = LocalMessageHold.current
    if (hold == null) {
        Box(modifier) { content(null) }
        return
    }
    var held by remember { mutableStateOf(false) }
    Box(
        modifier
            .selectableWords()
            .combinedClickable(
                onClick = onClick,
                onLongClickLabel = "${part.name} actions",
                onLongClick = { held = true },
            )
            .then(if (held) Modifier.border(2.dp, Accent, RoundedCornerShape(4.dp)) else Modifier),
    ) {
        DisableSelection { content { held = true } }
        if (held) HoldMenu(part, hold) { held = false }
    }
}

@Composable
private fun HoldMenu(part: HeldPart, hold: MessageHold, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val gap = with(LocalDensity.current) { 8.dp.roundToPx() }
    Popup(
        popupPositionProvider = remember(gap) { AbovePosition(gap) },
        onDismissRequest = onDismiss,
        properties = PopupProperties(focusable = true),
    ) {
        val shape = RoundedCornerShape(12.dp)
        Row(Modifier.background(SurfaceRaised, shape).border(1.dp, Outline, shape)) {
            if (part.imageUrl != null) {
                hold.actions.onAttach?.let { attach ->
                    HoldMenuItem("Quote") {
                        // The menu, and its scope, go only after the picture is written.
                        scope.launch {
                            val picture = attachable(context, part.name, part.imageUrl)
                            if (picture != null) {
                                attach(picture)
                            } else {
                                Toast.makeText(context, "Could not attach the picture", Toast.LENGTH_SHORT).show()
                            }
                            onDismiss()
                        }
                    }
                }
            } else {
                hold.quote?.let { quote ->
                    HoldMenuItem("Quote") {
                        onDismiss()
                        quote(part.quoteText)
                    }
                }
            }
            part.source?.let { source ->
                HoldMenuItem("Copy") {
                    scope.launch {
                        clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(part.name, source)))
                        onDismiss()
                    }
                }
            }
            HoldMenuItem("Whole message") {
                onDismiss()
                hold.onWhole()
            }
            hold.fork?.let { fork ->
                HoldMenuItem("Fork") {
                    onDismiss()
                    fork()
                }
            }
        }
    }
}

@Composable
private fun HoldMenuItem(label: String, onClick: () -> Unit) {
    TextButton(onClick = onClick, modifier = Modifier.heightIn(min = 48.dp)) { Text(label, color = TextPrimary, maxLines = 1) }
}

/** Above the block, or at the top of the window when the block starts above it. */
private class AbovePosition(private val gap: Int) : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset = IntOffset(
        x = (anchorBounds.center.x - popupContentSize.width / 2)
            .coerceIn(0, maxOf(0, windowSize.width - popupContentSize.width)),
        y = (anchorBounds.top - gap - popupContentSize.height).coerceAtLeast(gap),
    )
}

/** A picture of the chat as a file the composer can pick, or null when it cannot be read. */
private suspend fun attachable(context: Context, name: String, url: String): ComposerImageSource? = withContext(Dispatchers.IO) {
    runCatching {
        val bytes = ThreadImageFile.parse(url)?.let { File(it.path).readBytes() }
            ?: Base64.decode(checkNotNull(ThreadImageData.parse(url)) { "not a picture" }.base64, Base64.DEFAULT)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val file = File(File(context.cacheDir, ShareImage.DIR).apply { mkdirs() }, "quote-${UUID.randomUUID()}")
        file.writeBytes(bytes)
        ComposerImageSource(
            contentUri = FileProvider.getUriForFile(context, ShareImage.authority(context), file).toString(),
            mimeType = bounds.outMimeType,
            displayName = name,
            sizeBytes = bytes.size.toLong(),
        )
    }.onFailure { Log.w(TAG, "picture could not be attached", it) }.getOrNull()
}
