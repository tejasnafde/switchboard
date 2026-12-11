package app.switchboard.mobile.ui.theme

import androidx.compose.ui.graphics.Color

val Background = Color(0xFF0A0A0A)
val Surface = Color(0xFF141414)
val SurfaceRaised = Color(0xFF1C1C1C)
val SurfaceSoft = Color(0xFF222327)
val TextPrimary = Color(0xFFE2E8F0)
val TextDim = Color(0xFF8B949E)
val TextFaint = Color(0xFF484F58)
val Outline = Color(0x1FFFFFFF)
val Accent = Color(0xFF58A6FF)
val OnAccent = Color(0xFF07111B)

// Chart series hues (the iOS chart's green, amber and red); never a status.
val ChartGreen = Color(0xFF3FB950)
val ChartAmber = Color(0xFFD29922)
val ChartRed = Color(0xFFF85149)

// Status tokens, named after the desktop CSS variables (--error, --warning, --success).
// Fills and icons only: text in a status colour uses the Text* tokens below.
val StatusError = Color(0xFFF4691F)
val StatusWarning = Color(0xFFF5E08A)
val StatusSuccess = Color(0xFF34B86C)

// Status text (--text-error, --text-warning, --text-success).
val TextError = Color(0xFFF4691F)
val TextWarning = Color(0xFFF5E08A)
val TextSuccess = Color(0xFF34B86C)

/** Filled destructive buttons (--color-destructive-fill), with a white label. */
val DestructiveFill = Color(0xFFC2410C)
val OnDestructiveFill = Color(0xFFFFFFFF)

// Usage bars (--bar-neutral, --bar-fill, --bar-track, --tick).
val BarNeutral = Color(0xFF7D8793)

/** A bar with room left: an alias of [BarNeutral], so the neutral colour is set once. */
val BarFill = BarNeutral
val BarTrack = Color(0x17FFFFFF)
val Tick = Color(0xFFE2E8F0)

/** Demo mode: the strip, badges and Leave demo. Text on a dark violet tint. */
val Violet = Color(0xFFA78BFA)
val VioletTint = Color(0x29A78BFA)

/**
 * The desktop's light-theme status values. The phone draws only the dark theme
 * today; these keep the palette in one place for when it gets a light one. In
 * light the warning fill is a bright straw, so warning text must use
 * [LightStatus.TextWarning].
 */
object LightStatus {
    val Error = Color(0xFFD14A00)
    val Warning = Color(0xFFE3C41F)
    val Success = Color(0xFF16A34A)
    val TextError = Color(0xFFB34200)
    val TextWarning = Color(0xFF7D6200)
    val TextSuccess = Color(0xFF147739)
    val BarNeutral = Color(0xFF76808C)
}
