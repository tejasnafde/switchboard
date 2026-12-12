package app.switchboard.mobile.ui.components

import androidx.compose.ui.unit.dp
import app.switchboard.mobile.ui.theme.Accent
import app.switchboard.mobile.ui.theme.StatusError
import app.switchboard.mobile.ui.theme.StatusSuccess
import app.switchboard.mobile.ui.theme.StatusWarning
import app.switchboard.mobile.ui.theme.TextDim
import app.switchboard.mobile.ui.theme.SwitchboardDimensions
import org.junit.Assert.assertEquals
import org.junit.Test

class UiFoundationContractTest {
    @Test
    fun `all standalone controls keep the 48 dp touch target`() {
        assertEquals(48.dp, SwitchboardDimensions.minimumTouchTarget)
    }

    @Test
    fun `status tones use the canonical restrained palette`() {
        assertEquals(TextDim, StatusTone.NEUTRAL.indicatorColor)
        assertEquals(Accent, StatusTone.INFO.indicatorColor)
        assertEquals(StatusSuccess, StatusTone.SUCCESS.indicatorColor)
        assertEquals(StatusWarning, StatusTone.WARNING.indicatorColor)
        assertEquals(StatusError, StatusTone.ERROR.indicatorColor)
    }

    @Test
    fun `inline status chooses the matching material indicator`() {
        assertEquals(StatusIndicatorKind.NONE, InlineStatusProgress.None.indicatorKind)
        assertEquals(StatusIndicatorKind.INDETERMINATE, InlineStatusProgress.Indeterminate.indicatorKind)
        assertEquals(StatusIndicatorKind.DETERMINATE, InlineStatusProgress.Determinate(0.4f).indicatorKind)
    }

    @Test
    fun `determinate status progress is bounded for material progress indicators`() {
        assertEquals(0f, InlineStatusProgress.Determinate(-1f).boundedValue)
        assertEquals(0.4f, InlineStatusProgress.Determinate(0.4f).boundedValue)
        assertEquals(1f, InlineStatusProgress.Determinate(3f).boundedValue)
    }
}
