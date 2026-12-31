package app.hirz.vault

import java.util.Locale

/** What a field is for that has "password" in its name or label, but no mark of its app or website that it is a password field. */
internal enum class Mention { PASSWORD, ADDRESS, OTHER }

/**
 * Forms put their own name in front of a field, and [labels] can say several things, so each is read by itself. In doubt the field
 * stays a password field, as it was before. A website writes the labels: only plain searches in a short text, no patterns that
 * can take forever.
 */
internal fun passwordMention(labels: List<String>): Mention {
    val texts = labels.map(::words)
    if (texts.any { it.has(HINTS) || it.has(OTHER_USES) && it.has(PASSWORDS) }) return Mention.OTHER
    val named = texts.filter { it.has(PASSWORDS) }
    // One label is enough that speaks of a password and of nothing else.
    val certain = texts.any { it.has(NEW_PASSWORDS) } || named.any { !it.has(ADDRESSES) && !it.has(RESETS) }
    if (certain) return Mention.PASSWORD
    if (asksForAddress(texts)) return Mention.ADDRESS
    if (texts.any { it.has(OTHER_USES) }) return Mention.OTHER
    // "Forgot password" and nothing more: nobody types the password there.
    return if (named.isNotEmpty() && named.all { text ->
            val rest = FORGOTTEN.fold(text) { left, phrase -> left.replace(phrase, " ") }
            rest != text && !rest.has(PASSWORDS) && "pass" !in rest
        }) Mention.OTHER else Mention.PASSWORD
}

/** Who forgot the password: "forgot-password-email", "Email to reset your password", or a form for that with a field "Email". */
private fun asksForAddress(texts: List<String>): Boolean {
    val addresses = texts.filter { it.has(ADDRESSES) && !it.has(NEGATIONS) }
    return addresses.any { text ->
        if (!text.has(RESETS)) !text.has(PASSWORDS) && texts.any { it.has(RESETS) }
        else ADDRESSES.maxOf(text::lastIndexOf) > PASSWORDS.maxOf(text::lastIndexOf) || run {
            val purpose = text.drop(ADDRESSES.map(text::indexOf).filter { it >= 0 }.min())
            val after = PURPOSES.map(purpose::indexOf).filter { it >= 0 }.minOrNull()
            after != null && purpose.drop(after).let { it.has(RESETS) && it.has(PASSWORDS) }
        }
    }
}

/** searchPasswords, search_passwords and "Search passwords" are the same. Other signs divide, as in "Password (hint: 8 letters)". */
internal fun words(label: String): String = " " + label.take(MOST_LETTERS)
    .replace(Regex("([a-z0-9])([A-Z])"), "$1 $2").lowercase(Locale.ROOT)
    .replace(Regex("[(),:;!?*]"), " | ").replace(Regex("[^\\p{L}\\p{M}\\p{N}|]"), " ").replace(Regex(" +"), " ").trim() + " "

private const val MOST_LETTERS = 200

internal fun String.has(words: List<String>) = words.any { it in this }

// With a space at an end, the word begins or ends there.
private val PASSWORDS = listOf("password", "passwd", "passcode", "كلمة المرور", "كلمة السر")
private val NEW_PASSWORDS = listOf(" new ", " confirm", " retype", " re type ", " reenter", " re enter ", " repeat", " verify", " current ", " old ",
    " again ", " pwd", " pass ", "الجديدة", "جديدة", "تأكيد", "تاكيد", "الحالية", "مرة أخرى")
private val ADDRESSES = listOf("email", " e mail", "username", "user name", " phone", " mobile", "البريد", "بريدك", "المستخدم", "هاتف", "جوال",
    "ايميل", "إيميل", "موبايل")
private val RESETS = listOf("forgot", " reset", "passwordreset", "recover", "retrieve", " lost ", "استعادة", "استرجاع", "استرداد", "إعادة تعيين",
    "اعادة تعيين", "إعادة ضبط", "اعادة ضبط", "نسيت")
private val PURPOSES = listOf(" to ", " for ", "استعادة", "استرجاع", "استرداد", "إعادة", "اعادة")
private val NEGATIONS = listOf(" not ", " differ", " unlike ", "تختلف", "يختلف", " لا ")
private val HINTS = listOf("password", "passwd", "passcode").flatMap { word -> listOf("hint", "hints", "reminder", "reminders").map { "$word $it " } } +
    listOf(" hint", " hints", " reminder").flatMap { word -> listOf("for", "about", "to", "password").map { "$word $it" } } +
    listOf("كلمة", "لكلمة", "عن كلمة", "حول كلمة").map { "تلميح $it" }
private val OTHER_USES = listOf(" search ", " searchpass", "passwordsearch", "passwordssearch", " filter ", " message ", " messages ", "بحث", "رسالة")
private val FORGOTTEN = listOf("forgot", "forgotten").flatMap { word -> listOf(" ", " my ", " your ", " the ", "").map { word + it } }
    .flatMap { listOf(it + "password", it + "passwd", it + "passcode") } + listOf("نسيت كلمة المرور", "نسيت كلمة السر")
