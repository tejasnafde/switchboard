package app.switchboard.mobile.domain.composer

/**
 * How an attached image is shrunk to fit the 3 MiB message limit. Port of
 * `src/shared/image-resize.ts`; keep the numbers and the copy in step.
 */
object ImageResizePlan {
    const val MESSAGE_WIRE_BUDGET = 3L * 1024 * 1024
    const val PNG_KEEP_WIRE_BYTES = 1024L * 1024

    /** Longest side sent to a provider: the Claude API refuses larger images in long chats. */
    const val MAX_IMAGE_LONG_SIDE = 2000

    enum class Format(val mimeType: String) { JPEG("image/jpeg"), PNG("image/png") }

    data class Attempt(val maxSide: Int, val quality: Int, val format: Format)

    /** Tried in order until one fits: full size first, then smaller and softer. */
    val JPEG_STEPS = listOf(
        Attempt(MAX_IMAGE_LONG_SIDE, 85, Format.JPEG),
        Attempt(1600, 85, Format.JPEG),
        Attempt(1280, 75, Format.JPEG),
        Attempt(1024, 70, Format.JPEG),
    )

    /**
     * What one image may use of the [remaining] budget when [imagesLeft]
     * images, itself included, are still to come. Without it the first photos
     * of a pick take it all and the later ones are refused.
     */
    fun share(remaining: Long, imagesLeft: Int): Long = remaining / maxOf(1, imagesLeft)

    /** Null for a GIF: re-encoding would drop its animation, so it is sent as is or refused. */
    fun attempts(sourceMimeType: String): List<Attempt>? = when (sourceMimeType) {
        "image/gif" -> null
        "image/png" -> listOf(Attempt(MAX_IMAGE_LONG_SIDE, 100, Format.PNG)) + JPEG_STEPS
        else -> JPEG_STEPS
    }

    data class Size(val width: Int, val height: Int)

    /** At most [maxSide] on the long side, keeping the aspect ratio. Never upscales. */
    fun fitWithin(width: Int, height: Int, maxSide: Int): Size {
        val longest = maxOf(width, height)
        if (width <= 0 || height <= 0 || longest <= maxSide) return Size(width, height)
        val ratio = maxSide.toDouble() / longest
        return Size(
            maxOf(1, Math.round(width * ratio).toInt()),
            maxOf(1, Math.round(height * ratio).toInt()),
        )
    }

    /**
     * Largest power-of-two `inSampleSize` that still decodes at least [maxSide]
     * on the long side, so a 50 MP photo never decodes at full size.
     */
    fun sampleSize(width: Int, height: Int, maxSide: Int): Int {
        val longest = maxOf(width, height)
        var sample = 1
        while (longest / (sample * 2) >= maxSide) sample *= 2
        return sample
    }

    fun dataUrlWireBytes(mimeType: String, byteLength: Long): Long =
        "data:$mimeType;base64,".length + 4 * ((byteLength + 2) / 3)

    fun attemptFits(attempt: Attempt, wireBytes: Long, remaining: Long): Boolean {
        val ceiling = if (attempt.format == Format.PNG) minOf(PNG_KEEP_WIRE_BYTES, remaining) else remaining
        return wireBytes <= ceiling
    }

    /** [tooBig]: the image is fine, but cannot go inside the message; it can still go as a file. */
    enum class Refusal(val tooBig: Boolean) {
        TOO_LARGE(true),
        OVER_MESSAGE_BUDGET(true),
        GIF_TOO_LARGE(true),
        GIF_TOO_WIDE(true),
        UNREADABLE(false),
        UNSUPPORTED_TYPE(false),
    }

    sealed interface Outcome<out T> {
        data class Fitted<T>(val result: T, val attempt: Attempt) : Outcome<T>
        data class Refused(val reason: Refusal) : Outcome<Nothing>
    }

    /**
     * Try each attempt until one fits this image's [share]; the last, smallest
     * one may use all that is [remaining]. [encode] returns the result and its
     * wire bytes.
     */
    fun <T> shrink(
        attempts: List<Attempt>,
        remaining: Long,
        share: Long = remaining,
        encode: (Attempt) -> Pair<T, Long>,
    ): Outcome<T> {
        var smallest = Long.MAX_VALUE
        attempts.forEachIndexed { index, attempt ->
            val (result, wireBytes) = encode(attempt)
            val ceiling = if (index == attempts.lastIndex) remaining else share
            if (attemptFits(attempt, wireBytes, ceiling)) return Outcome.Fitted(result, attempt)
            if (attempt.format == Format.JPEG) smallest = minOf(smallest, wireBytes)
        }
        return Outcome.Refused(
            if (smallest <= MESSAGE_WIRE_BUDGET) Refusal.OVER_MESSAGE_BUDGET else Refusal.TOO_LARGE,
        )
    }

    /** A GIF fits what is left, or is refused with the reason. */
    fun sendAsIs(longestSide: Int, wireBytes: Long, remaining: Long): Refusal? = when {
        longestSide > MAX_IMAGE_LONG_SIDE -> Refusal.GIF_TOO_WIDE
        wireBytes <= remaining -> null
        wireBytes <= MESSAGE_WIRE_BUDGET -> Refusal.OVER_MESSAGE_BUDGET
        else -> Refusal.GIF_TOO_LARGE
    }

    fun refusalMessage(name: String, reason: Refusal): String = when (reason) {
        Refusal.GIF_TOO_WIDE ->
            "$name is a GIF over $MAX_IMAGE_LONG_SIDE px on its long side; GIFs are sent unchanged to keep their animation"
        Refusal.TOO_LARGE -> "$name is still over 3 MB after shrinking it to ${JPEG_STEPS.last().maxSide} px"
        Refusal.OVER_MESSAGE_BUDGET -> "$name did not fit: the images in one message can total at most 3 MB"
        Refusal.GIF_TOO_LARGE -> "$name is a GIF over 3 MB; GIFs are sent unchanged to keep their animation"
        Refusal.UNSUPPORTED_TYPE -> "$name must be PNG, JPEG, WebP, or GIF"
        Refusal.UNREADABLE -> "$name could not be read"
    }

    /** What an EXIF orientation tag asks for, applied before the EXIF is dropped. */
    data class Orientation(val rotateDegrees: Int, val mirror: Boolean) {
        /** 90 and 270 swap width and height. */
        val swapsSides: Boolean get() = rotateDegrees % 180 != 0
    }

    /** EXIF `Orientation` values 1-8; anything else is upright. */
    fun orientation(exif: Int): Orientation = when (exif) {
        2 -> Orientation(0, true)
        3 -> Orientation(180, false)
        4 -> Orientation(180, true)
        5 -> Orientation(90, true)
        6 -> Orientation(90, false)
        7 -> Orientation(270, true)
        8 -> Orientation(270, false)
        else -> Orientation(0, false)
    }
}
