package app.switchboard.mobile.ui.thread

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import app.switchboard.mobile.protocol.JsonArray
import app.switchboard.mobile.protocol.JsonCodec
import app.switchboard.mobile.protocol.JsonObject
import app.switchboard.mobile.protocol.JsonString
import app.switchboard.mobile.ui.theme.SwitchboardTheme
import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Runs tests/fixtures/math-cases.json, the vectors tests/unit/math-text.test.ts checks. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w411dp-h891dp-xxhdpi")
class MathTextFixturesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun everyFixtureCaseReadsAsOnTheOtherClients() {
        val cases = (loadFixture() as JsonArray).values.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        cases.forEach { case ->
            val text = ThreadRichTextParser.parse(case.str("markdown")).joinToString("\n") { block ->
                when (block) {
                    is RichTextBlock.Paragraph -> block.inlines.plainText()
                    is RichTextBlock.Code -> block.text
                    else -> error("${case.str("id")}: unexpected $block")
                }
            }
            assertEquals(case.str("id"), case.str("text"), text)
        }
    }

    /** Writes build/math-shots/math.png for a person to look at. */
    @Test
    fun aReplyWithMathShowsReadableText() {
        compose.setContent {
            SwitchboardTheme {
                Box(
                    Modifier.width(411.dp).testTag("reply")
                        .background(MaterialTheme.colorScheme.background).padding(16.dp),
                ) { ThreadRichText(REPLY) }
            }
        }
        compose.onNodeWithText("1 + 2 + … + n = (n (n + 1))/2").assertIsDisplayed()
        val view = compose.activity.findViewById<ViewGroup>(android.R.id.content)
        val full = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        view.draw(Canvas(full))
        val bounds = compose.onNodeWithTag("reply").fetchSemanticsNode().boundsInRoot
        val shot = Bitmap.createBitmap(full, 0, 0, bounds.width.toInt(), bounds.height.toInt())
        File("build/math-shots").apply { mkdirs() }.resolve("math.png").outputStream().use {
            shot.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun JsonObject.str(key: String) = (values.getValue(key) as JsonString).value

    private fun loadFixture() = JsonCodec.parse(
        String(
            Files.readAllBytes(
                generateSequence(Path.of("").toAbsolutePath()) { it.parent }
                    .map { it.resolve("tests/fixtures/math-cases.json") }
                    .firstOrNull(Files::exists)
                    ?: error("Missing tests/fixtures/math-cases.json"),
            ),
            Charsets.UTF_8,
        ),
    )

    private companion object {
        val REPLY = """
            |The sum of the first ${'$'}n${'$'} numbers, for ${'$'}n \ge 1${'$'}:
            |
            |${"$$"}
            |1 + 2 + \dots + n = \frac{n (n + 1)}{2}
            |${"$$"}
            |
            |- The error falls as ${'$'}\sigma^2 / n${'$'}, so ${'$'}\sigma_{\text{mean}} = \frac{\sigma}{\sqrt{n}}${'$'}.
            |- A plan costs ${'$'}5 to start and ${'$'}10 later.
            |- Run `echo ${'$'}HOME` first.
            |
            |No plain form, so the source shows:
            |
            |${"$$"}\begin{pmatrix} a & b \\ c & d \end{pmatrix}${"$$"}
        """.trimMargin()
    }
}
