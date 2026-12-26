package app.hirz.vault

import android.app.Activity
import android.content.ClipboardManager
import android.content.pm.PackageInfo
import android.content.pm.Signature
import android.content.pm.SigningInfo
import android.os.Looper
import java.security.MessageDigest
import java.time.Duration
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Stage2HardeningTest {
    @Test
    fun signerReadsSingleCertificateWithSigningCertificatesFlag() {
        val context = RuntimeEnvironment.getApplication()
        val certBytes = "browser-release-signing-cert".toByteArray(Charsets.UTF_8)
        val expectedHex = MessageDigest.getInstance("SHA-256")
            .digest(certBytes)
            .joinToString("") { "%02X".format(it) }

        val pkgInfo = PackageInfo().apply { packageName = "org.example.browser" }
        val signingInfo = SigningInfo()
        Shadows.shadowOf(signingInfo).setSignatures(arrayOf(Signature(certBytes)))
        pkgInfo.signingInfo = signingInfo
        Shadows.shadowOf(context.packageManager).installPackage(pkgInfo)

        assertEquals(expectedHex, context.signer("org.example.browser"))

        Shadows.shadowOf(signingInfo).setSignatures(
            arrayOf(Signature(certBytes), Signature(byteArrayOf(0x01, 0x02, 0x03)))
        )
        assertNull(context.signer("org.example.browser"))
        assertNull(context.signer("org.example.missing"))
    }

    @Test
    fun sensitiveClipboardAutoClearsAfterDelayEvenWithoutWindowFocus() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val clipboard = requireNotNull(activity.getSystemService(ClipboardManager::class.java))

        SensitiveClipboard.copy(activity, "quick-fill-secret", 15_000L)
        assertTrue(clipboard.hasPrimaryClip())
        assertEquals(
            true,
            clipboard.primaryClipDescription?.extras?.getBoolean("android.content.extra.IS_SENSITIVE", false),
        )

        activity.finish()
        Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(15))
        assertFalse(clipboard.hasPrimaryClip())
    }

    @Test
    fun autofillDomainsAreStrictByDefaultAndRequireOptInPerDomain() {
        val context = RuntimeEnvironment.getApplication()
        assertTrue(AutofillDomains.subdomainDomains(context, "vault", "").isEmpty())
        assertFalse(matchesAutofillHost("amazon.com", "signin.amazon.com", AutofillDomains.subdomainDomains(context, "vault", "")))
        assertTrue(matchesAutofillHost("amazon.com", "www.amazon.com", AutofillDomains.subdomainDomains(context, "vault", "")))

        assertFalse(AutofillDomains.setEnabled(context, "signin.amazon.com", true, "vault"))
        assertFalse(AutofillDomains.setEnabled(context, "co.uk", true, "vault"))
        assertTrue(AutofillDomains.setEnabled(context, "amazon.com", true, "vault"))
        assertTrue("amazon.com" in AutofillDomains.subdomainDomains(context, "vault", ""))
        assertTrue(matchesAutofillHost("amazon.com", "signin.amazon.com", AutofillDomains.subdomainDomains(context, "vault", "")))

        assertTrue(AutofillDomains.setEnabled(context, "amazon.com", false, "vault"))
        assertFalse("amazon.com" in AutofillDomains.subdomainDomains(context, "vault", ""))
        assertFalse(matchesAutofillHost("amazon.com", "signin.amazon.com", AutofillDomains.subdomainDomains(context, "vault", "")))
    }
}
