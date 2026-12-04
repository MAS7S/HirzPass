package app.hirz.vault;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.view.HapticFeedbackConstants;
import java.util.UUID;

// All calls run on the UI thread. The marker survives the private Autofill activity.
final class SensitiveClipboard {
    private static final String MARK = "app.hirz.clipboard";
    private static final Handler TIMER = new Handler(Looper.getMainLooper());
    private static Runnable clearTask;
    private static String mark;
    private static long expiry;

    private SensitiveClipboard() {}

    static void copy(Activity activity, String value, long delayMs) {
        Context context = activity.getApplicationContext();
        ClipboardManager clipboard = context.getSystemService(ClipboardManager.class);
        if (clipboard == null) throw new IllegalStateException("Clipboard unavailable");
        String next = UUID.randomUUID().toString();
        ClipData clip = ClipData.newPlainText("HirzPass", value);
        PersistableBundle extras = new PersistableBundle();
        extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
        extras.putString(MARK, next);
        clip.getDescription().setExtras(extras);
        clipboard.setPrimaryClip(clip);
        cancelTimer();
        mark = next;
        expiry = SystemClock.elapsedRealtime() + delayMs;
        clearTask = () -> clearExpired(context, false);
        TIMER.postDelayed(clearTask, delayMs);
        activity.getWindow().getDecorView().performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
    }

    static void clear(Activity activity) {
        expiry = 0;
        clearExpired(activity, activity.hasWindowFocus());
    }

    static void clearExpired(Context context, boolean hasFocus) {
        if (mark == null || SystemClock.elapsedRealtime() < expiry) return;
        ClipboardManager clipboard = context.getSystemService(ClipboardManager.class);
        ClipDescription description = clipboard == null ? null : clipboard.getPrimaryClipDescription();
        // Android may block background clipboard access. Retry when HirzPass regains focus.
        if (description == null && !hasFocus) return;
        if (description != null && description.getExtras() != null &&
            mark.equals(description.getExtras().getString(MARK))) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) clipboard.clearPrimaryClip();
            else clipboard.setPrimaryClip(ClipData.newPlainText("HirzPass", ""));
        }
        mark = null;
        cancelTimer();
    }

    private static void cancelTimer() {
        if (clearTask != null) TIMER.removeCallbacks(clearTask);
        clearTask = null;
    }
}
