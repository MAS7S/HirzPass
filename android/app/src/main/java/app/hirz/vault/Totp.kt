package app.hirz.vault

import com.google.common.io.BaseEncoding
import java.net.URI
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal fun totp(value: String): String? = totp(value, System.currentTimeMillis())

internal fun totp(value: String, now: Long): String? = runCatching {
    var secret = value.trim()
    var algorithm = "SHA1"
    var digits = "6"
    var period = "30"
    if (secret.startsWith("otpauth:", ignoreCase = true)) {
        val uri = URI(secret)
        require(uri.host.equals("totp", ignoreCase = true) && uri.rawUserInfo == null && uri.port == -1)
        val parameters = mutableMapOf<String, String>()
        for (entry in uri.rawQuery.orEmpty().split('&')) {
            val name = URLDecoder.decode(entry.substringBefore('='), "UTF-8")
            parameters.putIfAbsent(name, URLDecoder.decode(entry.substringAfter('=', ""), "UTF-8"))
        }
        secret = parameters["secret"].orEmpty()
        algorithm = parameters["algorithm"]?.uppercase(Locale.ROOT) ?: algorithm
        digits = parameters["digits"] ?: digits
        period = parameters["period"] ?: period
    }
    val normalized = secret.filterNot(Char::isWhitespace).trimEnd('=').uppercase(Locale.ROOT)
    require(normalized.length >= 2 && normalized.all { it in 'A'..'Z' || it in '2'..'7' })
    require(algorithm in setOf("SHA1", "SHA256", "SHA512") && digits in setOf("6", "8"))
    require(period.isNotEmpty() && period.all { it in '0'..'9' })
    val seconds = period.toInt()
    require(seconds > 0)
    val key = BaseEncoding.base32().decode(normalized)
    val mac = Mac.getInstance("Hmac$algorithm")
    try { mac.init(SecretKeySpec(key, mac.algorithm)) } finally { key.fill(0) }
    val digest = mac.doFinal(ByteBuffer.allocate(8).putLong(now / (seconds * 1000L)).array())
    val number = ByteBuffer.wrap(digest, digest.last().toInt() and 15, 4).int and Int.MAX_VALUE
    val radix = if (digits == "6") 1000000 else 100000000
    (number % radix).toString().padStart(digits.toInt(), '0')
}.getOrNull()
