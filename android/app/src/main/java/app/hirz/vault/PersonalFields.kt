package app.hirz.vault

import java.util.Locale

/** Whether a field asks for something about a person, such as a name, an address or a card. [MAYBE] can still be the name of an account. */
internal enum class Personal { YES, MAYBE, NO }

/**
 * What a field is for that is no clear login field. The website can say it with `autocomplete`, Chrome adds the label and its own
 * guess, and everywhere else the names and labels have to do. A login field next to it says more: "Name" above a password can be
 * the username, so that is only [Personal.MAYBE].
 */
internal fun personalField(hints: List<String>, html: Map<String, String>, labels: List<String>, kind: FieldKind): Personal {
    if (kind == FieldKind.PASSWORD || kind == FieldKind.OTP || namedForUser(hints, html)) return Personal.NO
    val said = (hints + html["autocomplete"].orEmpty().split(' ')).map { it.lowercase(Locale.ROOT) }
    if (said.any { it in PERSONAL_HINTS || it.startsWith("cc-") || it.startsWith("creditcard") }) return Personal.YES
    val texts = labels.map(::words)
    if (texts.any { it.has(ACCOUNT_WORDS) }) return Personal.NO
    if (texts.any { it.has(NAMES) }) return Personal.YES
    if (kind != FieldKind.UNKNOWN) return Personal.NO
    if (texts.any { it.has(PLACES) }) return Personal.YES
    val guesses = CHROME_GUESSES.flatMap { html[it].orEmpty().split(',', ' ') }.map { it.uppercase(Locale.ROOT) }
    if (guesses.any { guess -> CHROME_LOGINS.any { it in guess } }) return Personal.NO
    if (guesses.any { it in CHROME_MAYBE || it.startsWith("CREDIT_CARD_") }) return Personal.MAYBE
    if (guesses.any { guess -> CHROME_PERSONAL.any(guess::startsWith) }) return Personal.YES
    return if ("name" in said || texts.any { it in ONLY_A_NAME || it.has(CARDS) }) Personal.MAYBE else Personal.NO
}

/** From the standard of websites, and from Android and its library. */
private val PERSONAL_HINTS = setOf("given-name", "additional-name", "family-name", "honorific-prefix", "honorific-suffix", "organization",
    "organization-title", "street-address", "address-line1", "address-line2", "address-line3", "address-level1", "address-level2",
    "address-level3", "address-level4", "country", "country-name", "postal-code", "bday", "bday-day", "bday-month", "bday-year", "sex",
    "transaction-amount", "transaction-currency", "personname", "persongivenname", "personfamilyname", "personmiddlename",
    "personmiddleinitial", "personnameprefix", "personnamesuffix", "postaladdress", "streetaddress", "extendedaddress", "aptnumber",
    "addresslocality", "addressregion", "addresscountry", "dependentlocality", "postalcode", "extendedpostalcode", "gender",
    "birthdatefull", "birthdateday", "birthdatemonth", "birthdateyear")

// With a space at an end, the word begins or ends there.
private val ACCOUNT_WORDS = listOf("email", " e mail", "username", "user name", " user id ", " phone", " mobile", " account", " nickname",
    "البريد ", "بريدك", "بريد الكتروني", "بريد إلكتروني", "المستخدم", "ايميل", "إيميل", "هاتف", "جوال")
private val NAMES = listOf(" first name ", " firstname ", " given name ", " last name ", " lastname ", " family name ", " surname ", " middle name ",
    " full name ", " fullname ", " fname ", " lname ", "الاسم الأول", "الاسم الاول", "الاسم الأخير", "الاسم الاخير", "اسم العائلة", "اسم الأب",
    "الاسم الكامل", "الاسم بالكامل", "اسم المستلم")
private val PLACES = listOf(" address ", " address1 ", " address2 ", " street ", " apartment ", " apt ", " suite ", " city ", " town ", " state ", " province ",
    " county ", " country ", " zip ", " zipcode ", " postal ", " postcode ", " company ", " date of birth ", " birthday ", "العنوان", "عنوان",
    "الشارع", "الحي ", "المدينة", "المنطقة", "المحافظة", "الدولة", "البريدي", "بريدي ", "اسم الشركة", "تاريخ الميلاد")
private val CARDS = listOf(" card number ", " cardnumber ", " cvv ", " cvc ", " expiration date ", " expiry date ", " mm yy ", "رقم البطاقة", "تاريخ الانتهاء")
private val ONLY_A_NAME = setOf(" name ", " your name ", " الاسم ", " اسم ", " اسمك ")

// The attributes that Chrome adds for Android, and its names for the types of fields.
private val CHROME_GUESSES = listOf("computed-autofill-hints", "crowdsourcing-autofill-hints", "ua-autofill-hints")
private val CHROME_LOGINS = listOf("USERNAME", "PASSWORD", "EMAIL", "ONE_TIME_CODE", "PHONE_")
private val CHROME_MAYBE = setOf("NAME_FULL")
private val CHROME_PERSONAL = listOf("NAME_", "ALTERNATIVE_", "ADDRESS_HOME_", "COMPANY_NAME", "DELIVERY_INSTRUCTIONS", "IBAN_VALUE", "PASSPORT_",
    "DRIVERS_LICENSE_", "VEHICLE_", "FLIGHT_", "MERCHANT_PROMO_CODE", "NUMERIC_QUANTITY", "PRICE", "SEARCH_TERM", "SHIPMENT_", "ORDER_")
