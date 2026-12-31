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

/** What makes a form one for an address. A country is none: it also stands next to the phone number of a login. */
internal enum class AddressPart { FIRST_NAME, LAST_NAME, NAME, POSTAL_CODE, CITY, STREET }

/** Which part of an address a field asks for that [personalField] found. The name of the form can be in front, so a street comes last. */
internal fun addressPart(hints: List<String>, html: Map<String, String>, labels: List<String>): AddressPart? {
    val said = (hints + html["autocomplete"].orEmpty().split(' ')).map { it.lowercase(Locale.ROOT) }
    val texts = labels.map(::words)
    val guesses = CHROME_GUESSES.flatMap { html[it].orEmpty().split(',', ' ') }.map { it.uppercase(Locale.ROOT) }
    return PART_HINTS.firstOrNull { (_, names) -> said.any { it in names } }?.first
        ?: PART_WORDS.firstOrNull { (_, words) -> texts.any { it.has(words) } }?.first
        ?: AddressPart.NAME.takeIf { texts.any { it in ONLY_A_NAME } }
        ?: PART_GUESSES.firstOrNull { (_, names) -> guesses.any { it in names } }?.first
}

internal fun asksForEmail(html: Map<String, String>, labels: List<String>) = html["type"] == "email" ||
    labels.map(::words).any { it.has(EMAILS) }

/** The website speaks of a username, a password or a code, in `autocomplete` or in a label. Unlike an email, no address asks for that. */
internal fun asksForLogin(hints: List<String>, html: Map<String, String>, labels: List<String>) =
    (hints + html["autocomplete"].orEmpty().split(' ')).any { it.equals("username", true) || it.equals("newUsername", true) } ||
        labels.map(::words).any { it.has(LOGINS) }

/** A street or a city, and one more part. Names are not enough: a new account often asks for them before its password. */
internal fun isAddress(parts: Set<AddressPart>) = parts.size > 1 && (AddressPart.STREET in parts || AddressPart.CITY in parts)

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

// Also in extension/src/content/address-form.js: change both, and tests/fixtures/address-forms.json.
private val EMAILS = listOf("email", " e mail", "البريد ", "بريد الكتروني", "بريد إلكتروني", "ايميل", "إيميل")
private val LOGINS = listOf("username", "user name", " user id ", " userid ", " login ", "اسم المستخدم", "password", "passwd", "passcode",
    "كلمة المرور", "كلمة السر", "verification", " otp ", " one time ", "رمز التحقق", "رمز تحقق")
private val PART_HINTS = listOf(
    AddressPart.FIRST_NAME to setOf("given-name", "persongivenname"), AddressPart.LAST_NAME to setOf("family-name", "personfamilyname"),
    AddressPart.NAME to setOf("name", "personname"), AddressPart.POSTAL_CODE to setOf("postal-code", "postalcode"),
    AddressPart.CITY to setOf("address-level2", "addresslocality"),
    AddressPart.STREET to setOf("street-address", "address-line1", "streetaddress", "postaladdress"))
private val PART_WORDS = listOf(
    AddressPart.FIRST_NAME to listOf(" first name ", " firstname ", " given name ", " fname ", "الاسم الأول", "الاسم الاول"),
    AddressPart.LAST_NAME to listOf(" last name ", " lastname ", " family name ", " surname ", " lname ", "الاسم الأخير", "الاسم الاخير", "اسم العائلة"),
    AddressPart.NAME to listOf(" full name ", " fullname ", "الاسم الكامل", "الاسم بالكامل", "اسم المستلم"),
    AddressPart.POSTAL_CODE to listOf(" zip ", " zipcode ", " postal ", " postcode ", "الرمز البريدي", "رمز بريدي"),
    AddressPart.CITY to listOf(" city ", " town ", "المدينة"),
    AddressPart.STREET to listOf(" address ", " address1 ", " street ", "العنوان", "الشارع"))
private val PART_GUESSES = listOf(
    AddressPart.FIRST_NAME to setOf("NAME_FIRST"), AddressPart.LAST_NAME to setOf("NAME_LAST"), AddressPart.NAME to setOf("NAME_FULL"),
    AddressPart.POSTAL_CODE to setOf("ADDRESS_HOME_ZIP"), AddressPart.CITY to setOf("ADDRESS_HOME_CITY"),
    AddressPart.STREET to setOf("ADDRESS_HOME_LINE1", "ADDRESS_HOME_STREET_ADDRESS"))

// The attributes that Chrome adds for Android, and its names for the types of fields.
private val CHROME_GUESSES = listOf("computed-autofill-hints", "crowdsourcing-autofill-hints", "ua-autofill-hints")
private val CHROME_LOGINS = listOf("USERNAME", "PASSWORD", "EMAIL", "ONE_TIME_CODE", "PHONE_")
private val CHROME_MAYBE = setOf("NAME_FULL")
private val CHROME_PERSONAL = listOf("NAME_", "ALTERNATIVE_", "ADDRESS_HOME_", "COMPANY_NAME", "DELIVERY_INSTRUCTIONS", "IBAN_VALUE", "PASSPORT_",
    "DRIVERS_LICENSE_", "VEHICLE_", "FLIGHT_", "MERCHANT_PROMO_CODE", "NUMERIC_QUANTITY", "PRICE", "SEARCH_TERM", "SHIPMENT_", "ORDER_")
