package app.hirz.vault

import android.content.Context
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import org.json.JSONObject

/** The badge the app shows beside an item that has no picture of its own, the same as on Browse. */
internal fun JSONObject.badge(): Int =
    if (optJSONObject("siteKey") != null) R.drawable.badge_passkey else R.drawable.badge_password

/** A row of an account list with its badge before the text. */
internal fun Context.withBadge(row: View, badge: Int): LinearLayout = LinearLayout(this).apply {
    val density = resources.displayMetrics.density
    gravity = Gravity.CENTER_VERTICAL
    setPaddingRelative((12 * density).toInt(), 0, 0, 0)
    addView(ImageView(context).apply {
        setImageResource(badge)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }, LinearLayout.LayoutParams((36 * density).toInt(), (36 * density).toInt()))
    addView(row, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
}
