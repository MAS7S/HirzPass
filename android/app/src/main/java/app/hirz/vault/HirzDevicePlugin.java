package app.hirz.vault;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.view.WindowManager;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.annotation.ActivityCallback;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "HirzDevice")
public final class HirzDevicePlugin extends Plugin {
    private static final String MARK = "app.hirz.clipboard";
    private final Handler clipboardTimer = new Handler(Looper.getMainLooper());
    private final Runnable clearTask = this::clearOwnedClipboard;
    private String clipboardMark;
    private long clipboardExpiry;

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        // Android resumes the Activity even when WebView does not emit focus/visibility events.
        notifyListeners("serviceSettingsChanged", new JSObject(), true);
    }

    @PluginMethod
    public void vaultUnlock(PluginCall call) {
        startActivityForResult(call, new Intent(getContext(), VaultUnlockActivity.class), "deviceVerified");
    }

    @ActivityCallback
    private void deviceVerified(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) { call.reject("Authentication cancelled"); return; }
        byte[] secret = null;
        try {
            String id = call.getString("id", "");
            VaultUnlockKey keys = new VaultUnlockKey(getContext());
            JSObject response = new JSObject();
            if (call.getBoolean("enroll", false)) {
                secret = new byte[32];
                new java.security.SecureRandom().nextBytes(secret);
                keys.enroll(id, secret);
            } else secret = keys.unlock(id);
            response.put("secret", android.util.Base64.encodeToString(secret, android.util.Base64.NO_WRAP));
            call.resolve(response);
        } catch (Exception error) { call.reject("Device unlock unavailable"); }
        finally { if (secret != null) java.util.Arrays.fill(secret, (byte) 0); }
    }

    @PluginMethod
    public void removeVaultUnlock(PluginCall call) {
        try { new VaultUnlockKey(getContext()).remove(call.getString("id", "")); call.resolve(); }
        catch (Exception error) { call.reject("Could not remove device key"); }
    }

    @PluginMethod
    public void autofillSuggestions(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 26 && !(getActivity() instanceof FillPicker)) {
            NativeVault vault = new NativeVault(getContext());
            try {
                if (call.getBoolean("clear", false)) vault.clear();
                else if (call.getArray("records") != null)
                    vault.replace(call.getString("profile", ""), call.getArray("rows"), call.getArray("records"));
            } catch (Exception error) {
                vault.clear();
                call.reject("Autofill snapshot unavailable");
                return;
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void autofillPending(PluginCall call) {
        try {
            NativeVault store = new NativeVault(getContext());
            if (call.hasOption("token")) store.acknowledge(call.getString("token"));
            call.resolve(new JSObject().put("changes", store.pending(call.getString("profile", ""))));
        } catch (Exception e) { call.reject("Pending changes unavailable"); }
    }

    @PluginMethod
    public void autofillTest(PluginCall call) {
        getActivity().startActivity(new Intent(getContext(), AutofillTestActivity.class));
        call.resolve();
    }

    @PluginMethod
    public void keyboardAutomation(PluginCall call) {
        getActivity().startActivity(new Intent(getContext(), HirzKeyboardSettingsActivity.class));
        call.resolve();
    }
    @PluginMethod
    public void lockFillMemory(PluginCall call) {
        FillMemory.INSTANCE.clear();
        call.resolve();
    }

    @PluginMethod
    public void siteCredentialRequest(PluginCall call) {
        JSObject result = new JSObject();
        if (Build.VERSION.SDK_INT >= 34 && getActivity() instanceof SiteCredentialVault activity) {
            result.put("request", activity.takeRequest());
        }
        call.resolve(result);
    }

    @PluginMethod
    public void finishSiteCredential(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 34 && getActivity() instanceof SiteCredentialVault activity) {
            activity.complete(call.getString("response"));
        }
        call.resolve();
    }

    @PluginMethod
    public void configureSiteCredentials(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) { call.reject("Unavailable"); return; }
        try {
            androidx.credentials.CredentialManager.create(getContext()).createSettingsPendingIntent().send();
            call.resolve();
        } catch (Exception e) { call.reject("Credential settings unavailable"); }
    }

    @PluginMethod
    public void autofillStatus(PluginCall call) {
        JSObject state = new JSObject();
        boolean supported = Build.VERSION.SDK_INT >= 26 && getContext()
            .getSystemService(android.view.autofill.AutofillManager.class) != null;
        state.put("supported", supported);
        state.put("siteCredentials", Build.VERSION.SDK_INT >= 34);
        boolean keyboardEnabled = false;
        var manager = getContext().getSystemService(android.view.inputmethod.InputMethodManager.class);
        String keyboardId = new android.content.ComponentName(getContext(), HirzKeyboardService.class).flattenToShortString();
        if (manager != null) for (var keyboard : manager.getEnabledInputMethodList()) {
            if (keyboardId.equals(keyboard.getId())) keyboardEnabled = true;
        }
        String services = android.provider.Settings.Secure.getString(getContext().getContentResolver(),
            android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        boolean focusEnabled = false;
        if (services != null) for (String service : services.split(":")) {
            if (new android.content.ComponentName(getContext(), LoginFocusService.class)
                .equals(android.content.ComponentName.unflattenFromString(service))) focusEnabled = true;
        }
        state.put("keyboardAutomatic", keyboardEnabled && focusEnabled && KeyboardSwitch.INSTANCE.granted(getContext()) && KeyboardSwitch.INSTANCE.automaticEnabled(getContext()));
        boolean passkeyEnabled = false;
        if (Build.VERSION.SDK_INT >= 34) {
            try {
                var credentials = getContext().getSystemService(android.credentials.CredentialManager.class);
                passkeyEnabled = credentials != null && credentials.isEnabledCredentialProviderService(
                    new android.content.ComponentName(getContext(), SiteCredentialService.class));
            } catch (RuntimeException ignored) { /* Device may not expose Credential Manager yet. */ }
        }
        if (Build.VERSION.SDK_INT >= 34 && !passkeyEnabled) {
            // Some OEM CredentialManager implementations lag the secure provider selection.
            // Match the complete component; an installed/enabled manifest service is not enough.
            try {
                String providers = android.provider.Settings.Secure.getString(
                    getContext().getContentResolver(), "credential_service");
                var own = new android.content.ComponentName(getContext(), SiteCredentialService.class);
                if (providers != null) for (String provider : providers.split(":")) {
                    if (own.equals(android.content.ComponentName.unflattenFromString(provider))) passkeyEnabled = true;
                }
            } catch (RuntimeException ignored) { }
        }
        state.put("passkeyProviderEnabled", passkeyEnabled);
        state.put("enabled", supported && getContext().getSystemService(android.view.autofill.AutofillManager.class)
            .hasEnabledAutofillServices());
        try { state.put("count", new NativeVault(getContext()).index().length()); }
        catch (Exception ignored) { state.put("count", 0); }
        state.put("requests", FillDiagnostics.INSTANCE.snapshot());
        call.resolve(state);
    }

    @PluginMethod
    public void autofillDomains(PluginCall call) {
        try {
            var hosts = call.getArray("hosts", new JSArray());
            var domains = new java.util.TreeSet<String>();
            for (int i = 0; i < hosts.length(); i++) {
                String domain = AutofillDomains.INSTANCE.root(hosts.getString(i));
                if (domain != null) domains.add(domain);
            }
            var strict = AutofillDomains.INSTANCE.strict(getContext());
            var result = new JSArray();
            for (String domain : domains) result.put(new JSObject().put("domain", domain).put("enabled", !strict.contains(domain)));
            call.resolve(new JSObject().put("domains", result));
        } catch (Exception error) { call.reject("Unable to load autofill domains"); }
    }

    @PluginMethod
    public void setAutofillDomain(PluginCall call) {
        String domain = call.getString("domain", "");
        if (AutofillDomains.INSTANCE.setEnabled(getContext(), domain, call.getBoolean("enabled", true))) call.resolve();
        else call.reject("Unable to save autofill domain");
    }

    @PluginMethod
    public void openAutofillBrowser(PluginCall call) {
        String pkg = switch (call.getString("browser", "")) {
            case "chrome" -> "com.android.chrome";
            case "brave" -> "com.brave.browser";
            default -> "";
        };
        var launch = getContext().getPackageManager().getLaunchIntentForPackage(pkg);
        if (launch == null) { call.resolve(new JSObject().put("opened", false)); return; }
        try {
            getActivity().startActivity(launch);
            call.resolve(new JSObject().put("opened", true));
        } catch (android.content.ActivityNotFoundException | SecurityException error) {
            call.resolve(new JSObject().put("opened", false));
        }
    }

    @PluginMethod
    public void openAutofillSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < 26) { call.reject("Unavailable"); return; }
        try {
            if (call.getBoolean("manage", false)) {
                try {
                    getActivity().startActivity(new Intent("android.settings.AUTOFILL_SETTINGS"));
                } catch (android.content.ActivityNotFoundException ignored) {
                    getActivity().startActivity(new Intent(android.provider.Settings.ACTION_SETTINGS));
                }
            } else {
                getActivity().startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE,
                    Uri.parse("package:" + getContext().getPackageName())));
            }
            call.resolve();
        } catch (android.content.ActivityNotFoundException e) { call.reject("Settings unavailable"); }
    }

    @PluginMethod
    public void configureKeyboard(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (call.getBoolean("select", false)) {
                var keyboards = getContext().getSystemService(android.view.inputmethod.InputMethodManager.class);
                keyboards.showInputMethodPicker();
            } else {
                getActivity().startActivity(new Intent(android.provider.Settings.ACTION_INPUT_METHOD_SETTINGS));
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void installedAutofillApps(PluginCall call) {
        var manager = getContext().getPackageManager();
        var launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        var apps = new com.getcapacitor.JSArray();
        var seen = new java.util.HashSet<String>();
        var activities = manager.queryIntentActivities(launcher, android.content.pm.PackageManager.MATCH_ALL);
        activities.sort(new android.content.pm.ResolveInfo.DisplayNameComparator(manager));
        for (var activity : activities) {
            String pkg = activity.activityInfo.packageName;
            if (pkg.equals(getContext().getPackageName()) || !seen.add(pkg)) continue;
            String signature = HirzAutofillServiceKt.signer(getContext(), pkg);
            var app = new JSObject().put("pkg", pkg).put("signature", signature == null ? "" : signature)
                .put("label", activity.loadLabel(manager).toString());
            var drawable = activity.loadIcon(manager);
            if (drawable != null) {
                var bitmap = android.graphics.Bitmap.createBitmap(40, 40, android.graphics.Bitmap.Config.ARGB_8888);
                drawable.setBounds(0, 0, 40, 40);
                drawable.draw(new android.graphics.Canvas(bitmap));
                var output = new java.io.ByteArrayOutputStream();
                bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
                bitmap.recycle();
                app.put("icon", "data:image/png;base64," + android.util.Base64.encodeToString(output.toByteArray(), android.util.Base64.NO_WRAP));
            }
            apps.put(app);
        }
        call.resolve(new JSObject().put("apps", apps));
    }

    @PluginMethod
    public void autofillSigner(PluginCall call) {
        String pkg = call.getString("pkg", "");
        if (pkg.equals(getContext().getPackageName())) { call.reject("Package unavailable"); return; }
        String signature = HirzAutofillServiceKt.signer(getContext(), pkg);
        if (signature == null) { call.reject("Package unavailable"); return; }
        JSObject result = new JSObject();
        result.put("signature", signature);
        call.resolve(result);
    }

    @PluginMethod
    public void autofillTarget(PluginCall call) {
        JSObject result = new JSObject();
        if (Build.VERSION.SDK_INT >= 26 && getActivity() instanceof FillPicker picker) {
            JSObject target = picker.target();
            if (target == null) { picker.finish(); } else { result.put("target", target); }
        }
        call.resolve(result);
    }

    @PluginMethod
    public void completeAutofill(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (Build.VERSION.SDK_INT >= 26 && getActivity() instanceof FillPicker picker &&
                picker.deliver(call.getString("username", ""), call.getString("password", ""), call.getString("otp", ""), call.getString("field", ""))) call.resolve();
            else call.reject("Autofill request expired");
        });
    }

    @PluginMethod
    public void cancelAutofill(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 26 && getActivity() instanceof FillPicker) getActivity().finish();
        call.resolve();
    }

    @PluginMethod
    public void openWebsite(PluginCall call) {
        String address = call.getString("address");
        Uri url = Uri.parse(address == null ? "" : address);
        if (!("https".equals(url.getScheme()) || "http".equals(url.getScheme()))
                || url.getHost() == null || url.getUserInfo() != null) {
            call.reject("Invalid website");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, url);
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
                getActivity().startActivity(intent);
                call.resolve();
            } catch (android.content.ActivityNotFoundException error) {
                call.reject("No browser available");
            }
        });
    }

    @PluginMethod
    public void copySecret(PluginCall call) {
        String secret = call.getString("value");
        Integer delay = call.getInt("seconds");
        if (secret == null || secret.isEmpty() || delay == null || delay < 5 || delay > 60) {
            call.reject("Invalid clipboard request");
            return;
        }
        getActivity().runOnUiThread(() -> {
            ClipboardManager clipboard = getContext().getSystemService(ClipboardManager.class);
            if (clipboard == null) {
                call.reject("Clipboard unavailable");
                return;
            }
            clipboardMark = UUID.randomUUID().toString();
            ClipData clip = ClipData.newPlainText("HirzPass", secret);
            PersistableBundle extras = new PersistableBundle();
            extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
            extras.putString(MARK, clipboardMark);
            clip.getDescription().setExtras(extras);
            clipboard.setPrimaryClip(clip);
            getActivity().getWindow().getDecorView().performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS);
            clipboardExpiry = SystemClock.elapsedRealtime() + delay * 1000L;
            clipboardTimer.removeCallbacks(clearTask);
            clipboardTimer.postDelayed(clearTask, delay * 1000L);
            call.resolve();
        });
    }

    @PluginMethod
    public void clearClipboard(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            clipboardExpiry = 0;
            clearOwnedClipboard();
            call.resolve();
        });
    }

    void clearExpiredClipboard() {
        if (clipboardMark != null && SystemClock.elapsedRealtime() >= clipboardExpiry) clearOwnedClipboard();
    }

    private void clearOwnedClipboard() {
        if (clipboardMark == null || !getActivity().hasWindowFocus()) return;
        clipboardTimer.removeCallbacks(clearTask);
        ClipboardManager clipboard = getContext().getSystemService(ClipboardManager.class);
        ClipDescription description = clipboard == null ? null : clipboard.getPrimaryClipDescription();
        if (description != null && description.getExtras() != null &&
            clipboardMark.equals(description.getExtras().getString(MARK))) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) clipboard.clearPrimaryClip();
            else clipboard.setPrimaryClip(ClipData.newPlainText("HirzPass", ""));
        }
        clipboardMark = null;
    }

    @PluginMethod
    public void setCaptureAllowed(PluginCall call) {
        Boolean allowed = call.getBoolean("allowed");
        if (allowed == null) {
            call.reject("Missing screenshot preference");
            return;
        }
        getActivity().runOnUiThread(() -> {
            if (allowed) getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
            else getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            call.resolve();
        });
    }

    @PluginMethod
    public void saveBackup(PluginCall call) {
        String name = call.getString("name");
        String encrypted = call.getString("encrypted");
        if (name == null || !name.matches("hirz-[0-9-]+[.]json") || encrypted == null) {
            call.reject("Invalid backup");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "writeBackup");
    }

    @ActivityCallback
    private void writeBackup(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null ||
            result.getData().getData() == null) {
            call.resolve(new JSObject().put("saved", false));
            return;
        }
        execute(() -> {
            try (OutputStream stream = getContext().getContentResolver()
                .openOutputStream(result.getData().getData())) {
                if (stream == null) throw new IOException("Missing backup destination");
                stream.write(call.getString("encrypted").getBytes(StandardCharsets.UTF_8));
            } catch (IOException | SecurityException error) {
                call.reject("The encrypted backup could not be saved");
                return;
            }
            call.resolve(new JSObject().put("saved", true));
        });
    }
}
