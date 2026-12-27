package app.switchboard.mobile.domain.thread

/** LaTeX found in message text. `raw` keeps its delimiters. */
internal data class MathMatch(val raw: String, val tex: String, val display: Boolean)

/**
 * LaTeX math in message text: where it is, and how it reads as plain Unicode.
 * Port of src/shared/math-text.ts; both run tests/fixtures/math-cases.json.
 */
internal object MathText {
    private val inlineDouble = Regex("""\$\$((?:\\[^\n]|[^\\`\n\$])+)\$\$(?!\$)""")
    private val inlineSingle = Regex("""\$((?:\\[^\n]|[^\\`\n\$])+)\$(?:(?=(?:th|st|nd|rd)\b)|(?![\w\$(\{]))""")
    private val inlineParen = Regex("""\\\(((?:\\(?![()])[^\n]|[^\\`\n])+)\\\)""")
    private val price = Regex("""^\d[\d.,]*[kKmMbB]?\s+\(?[A-Za-z]{2}""")
    private val blockDouble = Regex("""\$\$((?:(?!\$\$|```|\n[ \t]*\n)[\s\S])+)\$\$[ \t]*(?:\n|$)""")
    private val blockBracket = Regex("""\\\[((?:(?!\\[\[\]]|```|\n[ \t]*\n)[\s\S])+)\\][ \t]*(?:\n|$)""")

    /** Math that starts at `index`. */
    fun matchInline(source: String, index: Int): MathMatch? {
        val prev = source.getOrNull(index - 1)
        if (prev == '\\') return null
        if (source.startsWith("\\(", index)) {
            val paren = inlineParen.matchAt(source, index) ?: return null
            val tex = paren.groupValues[1].trim()
            return if (tex.isEmpty()) null else MathMatch(paren.value, tex, false)
        }
        if (source[index] != '$' || prev != null && isWordOrDollar(prev)) return null
        val display = source.getOrNull(index + 1) == '$'
        val match = (if (display) inlineDouble else inlineSingle).matchAt(source, index) ?: return null
        val tex = match.groupValues[1]
        if (tex != tex.trim() || price.containsMatchIn(tex)) return null
        return MathMatch(match.value, tex, display)
    }

    /** A block at the start of `source`: whole lines, with no blank line inside. */
    fun matchBlock(source: String): MathMatch? {
        val match = blockDouble.matchAt(source, 0) ?: blockBracket.matchAt(source, 0) ?: return null
        val tex = match.groupValues[1].trim()
        return if (tex.isEmpty()) null else MathMatch(match.value, tex, true)
    }

    /** The formula in plain Unicode, or its source when a part of it has no plain form. */
    fun toText(math: MathMatch): String = Converter(math.tex).convert() ?: math.raw.trim()

    private fun isWordOrDollar(char: Char) =
        char in 'a'..'z' || char in 'A'..'Z' || char in '0'..'9' || char == '_' || char == '$'

    /** Relations and operators, written with a space on each side. */
    private val spaced = mapOf(
        "times" to "×", "cdot" to "·", "div" to "÷", "pm" to "±", "mp" to "∓", "le" to "≤", "leq" to "≤",
        "ge" to "≥", "geq" to "≥", "ne" to "≠", "neq" to "≠", "approx" to "≈", "equiv" to "≡", "sim" to "~",
        "propto" to "∝", "ll" to "≪", "gg" to "≫", "in" to "∈", "notin" to "∉", "subset" to "⊂",
        "subseteq" to "⊆", "cup" to "∪", "cap" to "∩", "to" to "→", "rightarrow" to "→", "leftarrow" to "←",
        "Rightarrow" to "⇒", "implies" to "⇒", "iff" to "⇔", "mapsto" to "↦", "land" to "∧", "lor" to "∨",
        "mid" to "|", "quad" to " ", "qquad" to " ",
    )

    private val symbols = mapOf(
        "alpha" to "α", "beta" to "β", "gamma" to "γ", "delta" to "δ", "epsilon" to "ε", "varepsilon" to "ε",
        "zeta" to "ζ", "eta" to "η", "theta" to "θ", "vartheta" to "ϑ", "iota" to "ι", "kappa" to "κ",
        "lambda" to "λ", "mu" to "μ", "nu" to "ν", "xi" to "ξ", "pi" to "π", "rho" to "ρ", "sigma" to "σ",
        "tau" to "τ", "upsilon" to "υ", "phi" to "φ", "varphi" to "φ", "chi" to "χ", "psi" to "ψ",
        "omega" to "ω", "Gamma" to "Γ", "Delta" to "Δ", "Theta" to "Θ", "Lambda" to "Λ", "Xi" to "Ξ",
        "Pi" to "Π", "Sigma" to "Σ", "Phi" to "Φ", "Psi" to "Ψ", "Omega" to "Ω", "infty" to "∞", "sum" to "∑",
        "prod" to "∏", "int" to "∫", "partial" to "∂", "nabla" to "∇", "forall" to "∀", "exists" to "∃",
        "neg" to "¬", "emptyset" to "∅", "ldots" to "…", "cdots" to "⋯", "dots" to "…", "circ" to "°",
        "prime" to "′", "ell" to "ℓ", "langle" to "⟨", "rangle" to "⟩", "lfloor" to "⌊", "rfloor" to "⌋",
        "lceil" to "⌈", "rceil" to "⌉", "vert" to "|", "left" to "", "right" to "", "big" to "", "Big" to "",
        "displaystyle" to "", "{" to "{", "}" to "}", "%" to "%", "$" to "$", "&" to "&", "#" to "#",
        "_" to "_", "|" to "‖", "," to " ", ";" to " ", ":" to " ", " " to " ", "!" to "",
    )

    private val functions =
        setOf("sin", "cos", "tan", "log", "ln", "exp", "lim", "max", "min", "arg", "det", "gcd", "mod")
    private val groupStyles =
        setOf("mathrm", "mathbf", "mathit", "mathsf", "mathcal", "boldsymbol", "operatorname")
    private val textStyles = setOf("text", "textbf", "textit", "textrm")
    private val blackboard = mapOf("N" to "ℕ", "Z" to "ℤ", "Q" to "ℚ", "R" to "ℝ", "C" to "ℂ", "P" to "ℙ")
    private val superscript = "0123456789+-=()abcdefghijklmnoprstuvwxyzT°′*"
        .zip("⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵀ°′*").toMap()
    private val subscript = "0123456789+-=()aehijklmnoprstuvx"
        .zip("₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ").toMap()

    private const val MAX_DEPTH = 20

    /** Thrown inside the converter: this source has something it cannot write as text. */
    private class NotText : RuntimeException()

    private class Converter(private val tex: String) {
        private var at = 0
        private var depth = 0

        fun convert(): String? = try {
            run(inGroup = false).trim()
        } catch (_: NotText) {
            null
        }

        private fun run(inGroup: Boolean): String {
            if (++depth > MAX_DEPTH) throw NotText()
            val out = StringBuilder()
            while (true) {
                val char = tex.getOrNull(at)
                if (char == null || char == '}') {
                    if (inGroup != (char == '}')) throw NotText()
                    at++
                    depth--
                    return tidy(out.toString())
                }
                if (char == '^' || char == '_') {
                    at++
                    out.setLength(out.trimEnd().length)
                    val argument = argument()
                    out.append(script(char, argument.trim()))
                    if (argument.endsWith(' ')) out.append(' ')
                } else {
                    out.append(next())
                }
            }
        }

        private fun next(): String {
            val char = tex[at++]
            return when {
                char == '{' -> run(inGroup = true)
                char == '\\' -> command()
                char == '&' -> throw NotText()
                char.isWhitespace() || char == '~' -> " "
                else -> char.toString()
            }
        }

        private fun skipSpace() {
            while (tex.getOrNull(at)?.isWhitespace() == true) at++
        }

        private fun argument(): String {
            skipSpace()
            val char = tex.getOrNull(at)
            if (char == null || char in "}^_") throw NotText()
            return next()
        }

        private fun command(): String {
            val start = at
            while (tex.getOrNull(at)?.let(::isLetter) == true) at++
            val word = at > start
            if (!word) {
                if (at >= tex.length || tex[at] == '\n') throw NotText()
                at++
            }
            val name = tex.substring(start, at)
            val hadSpace = word && tex.getOrNull(at)?.isWhitespace() == true
            if (hadSpace) skipSpace()
            spaced[name]?.let { return " $it " }
            symbols[name]?.let {
                // `\left.` is an invisible bracket.
                if ((name == "left" || name == "right") && tex.getOrNull(at) == '.') at++
                // The space after a command only ends its name, except before an operator: `\alpha + 1`.
                val following = tex.getOrNull(at)
                return if (hadSpace && !(following != null && (isLetter(following) || following == '\\'))) "$it " else it
            }
            if (name in functions) {
                val following = tex.getOrNull(at)
                val operand = following != null &&
                    (isLetter(following) || following in '0'..'9' || following == '\\')
                return if (operand) "$name " else name
            }
            if (name in groupStyles) return argument().trim()
            if (name in textStyles) return literal()
            if (name == "mathbb") return blackboard[argument().trim()] ?: throw NotText()
            if (name == "frac" || name == "dfrac" || name == "tfrac") {
                return " ${bracketed(argument())}/${bracketed(argument())} "
            }
            if (name == "sqrt" && tex.getOrNull(at) != '[') return "√${bracketed(argument())}"
            throw NotText()
        }

        /** The words of `\text{...}`, as written. */
        private fun literal(): String {
            val group = textGroup.matchAt(tex, at) ?: throw NotText()
            at += group.value.length
            return group.groupValues[1]
        }
    }

    private val textGroup = Regex("""\{([^\{\}\\\$]*)\}""")
    private val spaces = Regex(" +")
    private val spaceAfterOpening = Regex("""([(\[]) """)
    private val spaceBeforeClosing = Regex(""" ([)\],])""")
    private val compound = Regex("""[\s+\-=/<>]""")

    private fun isLetter(char: Char) = char in 'a'..'z' || char in 'A'..'Z'

    private fun tidy(text: String) = text.replace(spaces, " ")
        .replace(spaceAfterOpening, "$1")
        .replace(spaceBeforeClosing, "$1")

    /** An operand of `/` or `√` with more than one part needs brackets. */
    private fun bracketed(argument: String): String {
        val text = argument.trim()
        return if (compound.containsMatchIn(text)) "($text)" else text
    }

    private fun script(kind: Char, text: String): String {
        val table = if (kind == '^') superscript else subscript
        val chars = text.filterNot(Char::isWhitespace)
        if (chars.all(table::containsKey)) return chars.map(table::getValue).joinToString("")
        return if (chars.length == 1) "$kind$text" else "$kind($text)"
    }
}
