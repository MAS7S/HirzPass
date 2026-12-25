package app.hirz.vault

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import androidx.core.view.WindowCompat
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [27, 34])
class SystemBarColorTest {
    @Test fun `the system bars follow the theme and keep visible icons`() {
        val window = Robolectric.buildActivity(Activity::class.java).setup().get().window
        val bars = WindowCompat.getInsetsController(window, window.decorView)
        for (color in listOf(Color.BLACK, Color.WHITE, Color.BLACK)) {
            SystemBarColor.paint(window, color)
            assertEquals(color, (window.decorView.background as ColorDrawable).color)
            assertEquals(color == Color.WHITE, bars.isAppearanceLightStatusBars)
            assertEquals(color == Color.WHITE, bars.isAppearanceLightNavigationBars)
        }
    }
}
