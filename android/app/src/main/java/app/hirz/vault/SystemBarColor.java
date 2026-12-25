package app.hirz.vault;

import android.graphics.Color;
import android.os.Build;
import android.view.Window;
import androidx.core.graphics.ColorUtils;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

/** Paints the status bar and the navigation area in one color, with icons that stay visible on it. */
final class SystemBarColor {
    private SystemBarColor() {}

    @SuppressWarnings("deprecation") // Android 15 ignores the two bar colors and shows the decor view instead.
    static void paint(Window window, int color) {
        boolean light = ColorUtils.calculateLuminance(color) > 0.5;
        // Before Android 8 the navigation icons are always white.
        boolean darkNavigationIcons = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O;
        window.getDecorView().setBackgroundColor(color);
        window.setStatusBarColor(color);
        window.setNavigationBarColor(light && !darkNavigationIcons ? Color.BLACK : color);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(light);
        bars.setAppearanceLightNavigationBars(light && darkNavigationIcons);
    }
}
