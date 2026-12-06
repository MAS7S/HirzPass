package app.hirz.vault;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.credentials.CredentialManager;
import java.util.ArrayList;
import java.util.List;

final class AutofillSettingsRouter {
    static final String ACTION_AUTOFILL_SETTINGS = "android.settings.AUTOFILL_SETTINGS";

    static final class RouteCandidate {
        final String route;
        final Intent intent;

        RouteCandidate(String route, Intent intent) {
            this.route = route;
            this.intent = intent;
        }
    }

    private AutofillSettingsRouter() {}

    static List<RouteCandidate> candidates(String packageName, int sdkInt, boolean manage) {
        List<RouteCandidate> list = new ArrayList<>();
        if (!manage && sdkInt >= Build.VERSION_CODES.O) {
            list.add(new RouteCandidate(
                "autofill",
                new Intent(Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE,
                    Uri.parse("package:" + packageName))));
        }
        list.add(new RouteCandidate("autofill", new Intent(ACTION_AUTOFILL_SETTINGS)));
        if (sdkInt >= Build.VERSION_CODES.N) {
            list.add(new RouteCandidate(
                "defaultApps",
                new Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)));
        }
        if (sdkInt >= Build.VERSION_CODES.Q) {
            list.add(new RouteCandidate(
                "privacy",
                new Intent(Settings.ACTION_PRIVACY_SETTINGS)));
        }
        list.add(new RouteCandidate("settings", new Intent(Settings.ACTION_SETTINGS)));
        return list;
    }

    static String open(Activity activity, Context context, boolean manage) {
        if (activity == null || context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return null;
        }
        if (manage && tryCredentialSettings(context)) {
            return "credentials";
        }
        PackageManager pm = context.getPackageManager();
        List<RouteCandidate> list = candidates(context.getPackageName(), Build.VERSION.SDK_INT, manage);
        boolean triedCredentials = manage;
        for (RouteCandidate candidate : list) {
            if (!triedCredentials && !"autofill".equals(candidate.route)) {
                triedCredentials = true;
                if (tryCredentialSettings(context)) {
                    return "credentials";
                }
            }
            if (tryStartIntent(activity, pm, candidate.intent)) {
                return candidate.route;
            }
        }
        if (!triedCredentials && tryCredentialSettings(context)) {
            return "credentials";
        }
        return null;
    }

    private static boolean tryCredentialSettings(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return false;
        }
        try {
            PendingIntent pending = CredentialManager.create(context).createSettingsPendingIntent();
            if (pending == null) return false;
            pending.send();
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean tryStartIntent(Activity activity, PackageManager pm, Intent intent) {
        if (pm == null || intent == null || intent.resolveActivity(pm) == null) {
            return false;
        }
        try {
            activity.startActivity(intent);
            return true;
        } catch (ActivityNotFoundException | SecurityException ignored) {
            return false;
        }
    }
}
