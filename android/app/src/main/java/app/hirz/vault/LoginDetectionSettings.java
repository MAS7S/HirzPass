package app.hirz.vault;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.util.Consumer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/** Turns login field detection on and off, or opens the closest system page when the device does not allow that. */
final class LoginDetectionSettings {
    // Samsung keeps installed services one level below the main accessibility page. Undocumented, and One UI 9 no longer opens it.
    static final String SAMSUNG_INSTALLED_APPS = "com.samsung.accessibility.installed_service";

    private static final int CHECKS = 12;
    private static final long CHECK_MS = 250;
    private static final long RESTART_MS = 500;

    private static boolean resuming; // Only used on the main thread.

    private LoginDetectionSettings() {}

    /**
     * Call this on the main thread, and only after the user agreed. Needs the permission that switches keyboards.
     * Answers true once Android has really started or stopped the service.
     */
    static void set(Context context, boolean enabled, Consumer<Boolean> done) {
        LoginFocusService running = LoginFocusService.Companion.getActive();
        Handler handler = new Handler(Looper.getMainLooper());
        if (enabled && stopped(context)) {
            // Android starts a service that it stopped only after the setting was off for a moment.
            if (!write(context, false)) { done.accept(false); return; }
            // If that fails, the setting stays on as it was, and HirzPass still says that Android stopped the service.
            handler.postDelayed(() -> {
                if (write(context, true)) check(context, true, false, CHECKS, handler, done);
                else done.accept(false);
            }, RESTART_MS);
            return;
        }
        if (!enabled && running != null) running.disableSelf();
        else if (!write(context, enabled)) { done.accept(false); return; }
        check(context, enabled, enabled, CHECKS, handler, done);
    }

    private static void check(Context context, boolean enabled, boolean undo, int left, Handler handler, Consumer<Boolean> done) {
        boolean running = LoginFocusService.Companion.getActive() != null;
        if (running == enabled && enabled(context) == enabled) done.accept(true);
        else if (left > 0) handler.postDelayed(() -> check(context, enabled, undo, left - 1, handler, done), CHECK_MS);
        else {
            if (undo) write(context, false); // The device refused: do not leave the setting claiming it is on.
            done.accept(false);
        }
    }

    /** Adds or removes only the HirzPass service. Services of other apps stay as they are. */
    private static boolean write(Context context, boolean enabled) {
        if (!KeyboardSwitch.INSTANCE.granted(context) || enabled && !KeyboardSwitch.INSTANCE.automaticEnabled(context)) return false;
        ComponentName own = new ComponentName(context, LoginFocusService.class);
        String current = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        List<String> services = new ArrayList<>();
        if (current != null) for (String service : current.split(":")) {
            if (!service.isEmpty() && !own.equals(ComponentName.unflattenFromString(service))) services.add(service);
        }
        if (enabled) services.add(own.flattenToString());
        try {
            Settings.Secure.putString(context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, String.join(":", services));
            if (enabled) Settings.Secure.putInt(context.getContentResolver(), Settings.Secure.ACCESSIBILITY_ENABLED, 1);
            return true;
        } catch (RuntimeException refused) {
            return false;
        }
    }

    static boolean enabled(Context context) {
        String services = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (services == null) return false;
        ComponentName own = new ComponentName(context, LoginFocusService.class);
        for (String service : services.split(":")) {
            if (own.equals(ComponentName.unflattenFromString(service))) return true;
        }
        return false;
    }

    static boolean running() {
        return LoginFocusService.Companion.getActive() != null;
    }

    /** The owner turned it on, but Android does not run it. */
    static boolean stopped(Context context) {
        return enabled(context) && !running();
    }

    /** From the message of the HirzPass keyboard: starts what the owner had turned on, or opens the page where they can. */
    static void resume(Context context) {
        if (resuming) return;
        if (!KeyboardSwitch.INSTANCE.automaticEnabled(context)) {
            // Android does not list the service then. The switch for it is in HirzPass.
            context.startActivity(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } else if (stopped(context) && KeyboardSwitch.INSTANCE.granted(context)) {
            resuming = true;
            set(context, true, started -> {
                resuming = false;
                if (!started) open(context, Build.MANUFACTURER);
            });
        } else open(context, Build.MANUFACTURER);
    }

    static List<Intent> candidates(Context context, String manufacturer) {
        // Android's own Settings app scrolls to this entry and highlights it. Other versions ignore the extras.
        String entry = new ComponentName(context, LoginFocusService.class).flattenToString();
        Bundle arguments = new Bundle();
        arguments.putString(":settings:fragment_args_key", entry);
        Intent general = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
            .putExtra(":settings:fragment_args_key", entry).putExtra(":settings:show_fragment_args", arguments);
        return "samsung".equalsIgnoreCase(manufacturer)
            ? Arrays.asList(new Intent(SAMSUNG_INSTALLED_APPS), general) : Collections.singletonList(general);
    }

    static boolean open(Context context, String manufacturer) {
        for (Intent intent : candidates(context, manufacturer)) {
            if (!(context instanceof Activity)) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(intent);
                return true;
            } catch (ActivityNotFoundException | SecurityException ignored) { /* Try the general page. */ }
        }
        return false;
    }
}
