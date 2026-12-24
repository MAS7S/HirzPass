package app.hirz.vault;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/** Opens the system page that turns login field detection on, as close to the HirzPass entry as the device allows. */
final class LoginDetectionSettings {
    // Samsung keeps installed services one level below the main accessibility page. Undocumented, so it may be missing.
    static final String SAMSUNG_INSTALLED_APPS = "com.samsung.accessibility.installed_service";

    private LoginDetectionSettings() {}

    static boolean enabled(Context context) {
        String services = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (services == null) return false;
        ComponentName own = new ComponentName(context, LoginFocusService.class);
        for (String service : services.split(":")) {
            if (own.equals(ComponentName.unflattenFromString(service))) return true;
        }
        return false;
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

    static boolean open(Activity activity, String manufacturer) {
        for (Intent intent : candidates(activity, manufacturer)) {
            try {
                activity.startActivity(intent);
                return true;
            } catch (ActivityNotFoundException | SecurityException ignored) { /* Try the general page. */ }
        }
        return false;
    }
}
