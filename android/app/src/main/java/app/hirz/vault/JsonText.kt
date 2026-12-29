package app.hirz.vault

import com.getcapacitor.JSObject
import org.json.JSONArray
import org.json.JSONObject

/**
 * JSON that is finished text already. JSONObject writes a string one character at a time, and in a debug app that took
 * most of the time of loading a large vault. It writes a number as the text that the number gives, so this passes for one.
 */
internal class JsonText private constructor(private val text: String) : Number() {
    override fun toString() = text

    // Not a whole number: JSONObject would write it as one, without asking for the text.
    override fun toDouble() = 0.5
    override fun toFloat() = 0.5f
    override fun toLong() = 0L
    override fun toInt() = 0
    override fun toShort(): Short = 0
    override fun toByte(): Byte = 0

    /** Rows of texts, whole numbers and nulls, as an array of arrays. */
    class Rows {
        private val text = StringBuilder("[")
        private var inRow = false
        var count = 0
            private set

        /** Adds a value to the row and tells about how long it is. */
        fun put(value: Any?): Int {
            text.append(if (inRow) "," else if (count > 0) ",[" else "[")
            inRow = true
            if (value is String) return value.length.also { quote(value) }
            text.append(value as Long?)
            return 8
        }

        fun endRow() {
            text.append(']')
            inRow = false
            count++
        }

        /** For a JSONObject, which can take it only once. */
        fun json(): Any = text.append(']').toString().let { if (works) JsonText(it) else JSONArray(it) }

        /** Copies everything between two characters that need a backslash at once. */
        private fun quote(value: String) {
            text.append('"')
            var from = 0
            for (at in value.indices) {
                val char = value[at]
                // Half of a pair is no text that every reader takes.
                val half = char.isSurrogate() && !(if (char.isHighSurrogate()) value.getOrNull(at + 1)?.isLowSurrogate() == true
                    else value.getOrNull(at - 1)?.isHighSurrogate() == true)
                if (char >= ' ' && char != '"' && char != '\\' && !half) continue
                text.append(value, from, at)
                if (half) text.append("\\u").append(Integer.toHexString(char.code))
                else if (char < ' ') text.append("\\u00").append(HEX[char.code shr 4]).append(HEX[char.code and 15]) else text.append('\\').append(char)
                from = at + 1
            }
            text.append(value, from, value.length).append('"')
        }
    }

    private companion object {
        const val HEX = "0123456789abcdef"

        /** Whether the JSONObject of this phone, and the copy that Capacitor makes of it, do what the comment above says. If not, it takes the slow way. */
        val works = try {
            JSObject.fromJSONObject(JSONObject().put("a", JsonText("[\"b\"]"))).toString() == "{\"a\":[\"b\"]}"
        } catch (_: Exception) {
            false
        }
    }
}
