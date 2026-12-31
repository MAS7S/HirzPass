package app.hirz.vault;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.UriPermission;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.nfc.NfcAdapter;
import android.nfc.tech.IsoDep;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.util.Base64;
import android.view.WindowManager;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.annotation.ActivityCallback;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONArray;

@CapacitorPlugin(name = "HirzDevice")
public final class HirzDevicePlugin extends Plugin {
    private static final String MARK = "app.hirz.clipboard";
    private final Handler clipboardTimer = new Handler(Looper.getMainLooper());
    /** The pages of the app that are alive, also behind another app. */
    private static final java.util.Set<HirzDevicePlugin> alive = java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<>());

    @Override
    public void load() { alive.add(this); }

    /** A website or app just saved a passkey, or autofill a login. A vault that is open behind it shows it right away. */
    static void passkeySaved() {
        for (HirzDevicePlugin plugin : alive) plugin.notifyListeners("passkeySaved", new JSObject());
    }

    private final Runnable clearTask = () -> clearOwnedClipboard(false);
    private String clipboardMark;
    private long clipboardExpiry;

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        foreground = true;
        ComponentExposure.INSTANCE.syncAll(getContext());
        // Android resumes the Activity even when WebView does not emit focus/visibility events.
        notifyListeners("serviceSettingsChanged", new JSObject(), true);
    }

    private VaultUnlockPrompt unlockPrompt;
    private KeyboardPermission keyboardPermission;
    private final FileSave fileSave = new FileSave();
    private volatile PluginCall cardRead;
    private NfcAdapter cardAdapter;
    private final Handler cardTimer = new Handler(Looper.getMainLooper());
    private final Runnable cardTimeout = () -> finishCardRead(null);
    private boolean foreground;

    private NfcAdapter paymentCardAdapter() {
        return getActivity().getClass() == MainActivity.class ? NfcAdapter.getDefaultAdapter(getContext()) : null;
    }

    @PluginMethod
    public void cardNfcStatus(PluginCall call) {
        NfcAdapter adapter = paymentCardAdapter();
        call.resolve(new JSObject().put("supported", adapter != null).put("enabled", adapter != null && adapter.isEnabled()));
    }

    @PluginMethod
    public void openCardNfcSettings(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (paymentCardAdapter() == null) { call.reject("NFC unavailable"); return; }
            try {
                getActivity().startActivity(new Intent(Settings.ACTION_NFC_SETTINGS));
                call.resolve();
            } catch (android.content.ActivityNotFoundException error) {
                call.reject("NFC settings unavailable");
            }
        });
    }

    @PluginMethod
    public void readCardNfc(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            NfcAdapter adapter = paymentCardAdapter();
            if (!foreground || adapter == null || !adapter.isEnabled() || cardRead != null) {
                call.resolve();
                return;
            }
            cardRead = call;
            cardAdapter = adapter;
            AtomicBoolean reading = new AtomicBoolean();
            try {
                adapter.enableReaderMode(getActivity(), tag -> {
                    if (cardRead != call || !reading.compareAndSet(false, true)) return;
                    ContactlessCardReader.Card result = null;
                    try (IsoDep connection = IsoDep.get(tag)) {
                        if (connection != null && cardRead == call) {
                            connection.connect();
                            connection.setTimeout(1000);
                            result = ContactlessCardReader.read(command -> {
                                if (cardRead != call) throw new IOException("Card read ended");
                                return connection.transceive(command);
                            });
                        }
                    } catch (IOException | RuntimeException ignored) {
                        // An unsupported or removed card leaves manual entry available.
                    }
                    ContactlessCardReader.Card card = result;
                    getActivity().runOnUiThread(() -> {
                        if (cardRead == call) finishCardRead(card);
                    });
                }, NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_NFC_B | NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK, null);
                cardTimer.postDelayed(cardTimeout, 20_000);
            } catch (RuntimeException ignored) {
                finishCardRead(null);
            }
        });
    }

    @PluginMethod
    public void stopCardReader(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            finishCardRead(null);
            call.resolve();
        });
    }

    private void finishCardRead(ContactlessCardReader.Card result) {
        PluginCall call = cardRead;
        cardRead = null;
        cardTimer.removeCallbacks(cardTimeout);
        if (cardAdapter != null) {
            try { cardAdapter.disableReaderMode(getActivity()); }
            catch (RuntimeException ignored) { /* The activity can already be paused. */ }
            cardAdapter = null;
        }
        if (call == null) return;
        if (result == null || !foreground) call.resolve();
        else call.resolve(new JSObject().put("number", result.number()).put("expiry", result.expiry()));
    }

    @Override
    protected void handleOnPause() {
        foreground = false;
        finishCardRead(null);
        super.handleOnPause();
    }

    @PluginMethod
    public void vaultUnlock(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (unlockPrompt == null) unlockPrompt = new VaultUnlockPrompt(getActivity());
            unlockPrompt.start(call);
        });
    }

    @Override
    protected void handleOnDestroy() {
        alive.remove(this);
        foreground = false;
        finishCardRead(null);
        fileSave.clear();
        if (unlockPrompt != null) unlockPrompt.cancel();
        if (keyboardPermission != null) keyboardPermission.close();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void removeVaultUnlock(PluginCall call) {
        try { new VaultUnlockKey(getContext()).remove(call.getString("id", "")); call.resolve(); }
        catch (Exception error) { call.reject("Could not remove device key"); }
    }

    @PluginMethod
    public void invalidateFillSnapshot(PluginCall call) {
        try {
            String profile = call.getString("profile", "");
            boolean forget = Boolean.TRUE.equals(call.getBoolean("forget", false));
            NativeVault.Companion.invalidateSnapshot(getContext(), profile, forget);
            if (forget) AutofillDomains.INSTANCE.forgetVault(getContext(), profile);
            ComponentExposure.INSTANCE.syncQuickFillTile(getContext());
            call.resolve();
        } catch (Exception error) {
            call.reject("Could not invalidate autofill snapshot");
        }
    }

    @PluginMethod
    public void autofillSuggestions(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 26 && !(getActivity() instanceof FillPicker)) {
            try {
                if (call.getBoolean("clear", false)) NativeVault.Companion.clear(getContext());
                else if (call.getArray("records") != null) {
                    startAutofillDomains(call);
                    new NativeVault(getContext()).replace(call.getString("profile", ""), call.getArray("rows"), call.getArray("records"), call.getString("account", ""));
                }
            } catch (Exception error) {
                try { NativeVault.Companion.clear(getContext()); } catch (Exception ignored) { /* The next start tries again. */ }
                call.reject("Autofill snapshot unavailable");
                return;
            }
        }
        call.resolve();
    }

    /** At every start: the snapshot stays only when it belongs to one of the vaults of the current account. */
    @PluginMethod
    public void keepAutofillSnapshot(PluginCall call) {
        try {
            var profiles = new java.util.HashSet<String>();
            JSArray own = call.getArray("profiles", new JSArray());
            for (int i = 0; i < own.length(); i++) profiles.add(own.optString(i));
            NativeVault.Companion.keepSnapshotOf(getContext(), profiles);
            call.resolve();
        } catch (Exception error) {
            call.reject("Could not check the autofill snapshot");
        }
    }

    @PluginMethod
    public void autofillPending(PluginCall call) {
        try {
            NativeVault store = new NativeVault(getContext());
            String token = call.getString("token");
            if (token != null && !token.isEmpty()) store.acknowledge(token);
            String profile = call.getString("profile", "");
            JSONArray changes = (profile == null || profile.isEmpty()) ? new JSONArray() : store.pending(profile);
            call.resolve(new JSObject().put("changes", changes));
        } catch (android.security.keystore.UserNotAuthenticatedException authError) {
            call.reject("Pending changes unavailable", "AUTH_REQUIRED");
        } catch (Exception e) { call.reject("Pending changes unavailable"); }
    }

    @PluginMethod
    public void autofillWaiting(PluginCall call) {
        call.resolve(new JSObject().put("waiting", NativeVault.Companion.isWaiting(getContext(), call.getString("profile", ""))));
    }

    /** Asks for the fingerprint or the screen lock, so that the open vault may take over what waits for it. */
    @PluginMethod
    public void autofillAuthorize(PluginCall call) {
        if (Build.VERSION.SDK_INT < 30) { call.reject("Unavailable"); return; }
        getActivity().runOnUiThread(() -> WaitingPrompt.INSTANCE.start(getActivity(), call));
    }

    @PluginMethod
    public void forgetAutofillAccount(PluginCall call) {
        if (AutofillDomains.INSTANCE.forget(getContext(), call.getString("account", ""))) call.resolve();
        else call.reject("Could not forget the autofill choices");
    }

    @PluginMethod
    public void autofillTest(PluginCall call) {
        getActivity().startActivity(new Intent(getContext(), AutofillTestActivity.class));
        call.resolve();
    }

    @PluginMethod
    public void keyboardSettings(PluginCall call) {
        call.resolve(new JSObject().put("granted", KeyboardSwitch.INSTANCE.granted(getContext()))
            .put("automatic", KeyboardSwitch.INSTANCE.automaticEnabled(getContext()))
            .put("detection", LoginDetectionSettings.enabled(getContext()))
            .put("detectionRunning", LoginDetectionSettings.running())
            .put("shizukuInstalled", KeyboardPermission.installed(getContext()))
            .put("returnAfterFill", KeyboardSwitch.INSTANCE.returnsAfterFill(getContext())));
    }

    @PluginMethod
    public void setKeyboardSetting(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        String name = call.getString("name", "");
        if (enabled == null) { call.reject("Unable to save keyboard setting"); return; }
        switch (name) {
            case "automatic" -> {
                getActivity().runOnUiThread(() -> {
                    KeyboardSwitch.INSTANCE.setAutomatic(getContext(), enabled);
                    call.resolve();
                });
                return;
            }
            case "returnAfterFill" -> KeyboardSwitch.INSTANCE.setReturnAfterFill(getContext(), enabled);
            default -> { call.reject("Unable to save keyboard setting"); return; }
        }
        call.resolve();
    }

    @PluginMethod
    public void setLoginFieldDetection(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) { call.reject("Unable to save keyboard setting"); return; }
        getActivity().runOnUiThread(() -> LoginDetectionSettings.set(getContext(), enabled,
            changed -> call.resolve(new JSObject().put("changed", changed))));
    }

    @PluginMethod
    public void openLoginFieldDetection(PluginCall call) {
        if (LoginDetectionSettings.open(getActivity(), Build.MANUFACTURER)) call.resolve();
        else call.reject("Settings unavailable");
    }

    @PluginMethod
    public void copyKeyboardCommand(PluginCall call) {
        getContext().getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("ADB",
            "adb shell pm grant " + getContext().getPackageName() + " android.permission.WRITE_SECURE_SETTINGS"));
        call.resolve();
    }

    @PluginMethod
    public void grantKeyboardPermission(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (keyboardPermission == null) keyboardPermission = new KeyboardPermission(getActivity());
            keyboardPermission.request(outcome -> {
                call.resolve(new JSObject().put("outcome", outcome));
                return kotlin.Unit.INSTANCE;
            });
        });
    }

    @PluginMethod
    public void openShizuku(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (!KeyboardPermission.openShizuku(getActivity())) { call.reject("Shizuku unavailable"); return; }
            // The next step is shown over the app that has just opened.
            String message = call.getString("message", "");
            if (!message.isEmpty()) android.widget.Toast.makeText(getContext(), message, android.widget.Toast.LENGTH_LONG).show();
            call.resolve();
        });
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
        state.put("keyboardEnabled", keyboardEnabled);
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
        call.resolve(state);
    }

    @PluginMethod
    public void autofillRequests(PluginCall call) {
        var manager = getContext().getPackageManager();
        var requests = new JSArray();
        var recent = FillDiagnostics.INSTANCE.snapshot();
        for (int i = recent.length() - 1; i >= 0; i--) {
            var request = recent.optJSONObject(i);
            var row = new JSObject();
            String name = request.optString("pkg");
            try { name = manager.getApplicationLabel(manager.getApplicationInfo(name, 0)).toString(); }
            catch (android.content.pm.PackageManager.NameNotFoundException ignored) { /* The name of the package says enough. */ }
            row.put("app", name);
            for (String key : new String[] { "time", "manual", "users", "passwords", "codes", "unclear", "matches", "result" }) {
                row.put(key, request.opt(key));
            }
            requests.put(row);
        }
        call.resolve(new JSObject().put("requests", requests));
    }

    private void startAutofillDomains(PluginCall call) {
        AutofillDomains.INSTANCE.start(getContext(), call.getString("profile", ""), call.getString("account", ""),
            Boolean.TRUE.equals(call.getBoolean("earlier", false)));
    }

    @PluginMethod
    public void autofillDomains(PluginCall call) {
        try {
            startAutofillDomains(call);
            var hosts = call.getArray("hosts", new JSArray());
            var domains = new java.util.TreeSet<String>();
            for (int i = 0; i < hosts.length(); i++) {
                String domain = AutofillDomains.INSTANCE.root(hosts.getString(i));
                if (domain != null) domains.add(domain);
            }
            var subdomains = AutofillDomains.INSTANCE.subdomainDomains(getContext(), call.getString("profile", ""), call.getString("account", ""));
            var result = new JSArray();
            for (String domain : domains) result.put(new JSObject().put("domain", domain).put("enabled", subdomains.contains(domain)));
            call.resolve(new JSObject().put("domains", result));
        } catch (Exception error) { call.reject("Unable to load autofill domains"); }
    }

    @PluginMethod
    public void setAutofillDomain(PluginCall call) {
        String domain = call.getString("domain", "");
        if (AutofillDomains.INSTANCE.setEnabled(getContext(), domain, call.getBoolean("enabled", false), call.getString("profile", ""))) call.resolve();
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

    /** Turns HirzPass off as the system autofill service. Turning it on always needs Android's own page. */
    @PluginMethod
    public void disableAutofill(PluginCall call) {
        if (Build.VERSION.SDK_INT < 26) { call.reject("Unavailable"); return; }
        var manager = getContext().getSystemService(android.view.autofill.AutofillManager.class);
        if (manager != null) manager.disableAutofillServices();
        ComponentExposure.INSTANCE.syncQuickFillTile(getContext());
        call.resolve();
    }

    @PluginMethod
    public void openAutofillSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < 26) { call.reject("Unavailable"); return; }
        boolean manage = call.getBoolean("manage", false);
        Activity activity = getActivity();
        if (activity == null) { call.reject("Settings unavailable"); return; }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                call.reject("Settings unavailable");
                return;
            }
            String route = AutofillSettingsRouter.open(activity, getContext(), manage);
            if (route == null) call.reject("Settings unavailable");
            else call.resolve(new JSObject().put("opened", true).put("route", route));
        });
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
            clearOwnedClipboard(true);
            call.resolve();
        });
    }

    void clearExpiredClipboard() {
        if (clipboardMark != null && SystemClock.elapsedRealtime() >= clipboardExpiry) {
            clearOwnedClipboard(true);
        }
    }

    private void clearOwnedClipboard(boolean allowMissingDescription) {
        if (clipboardMark == null) return;
        clipboardTimer.removeCallbacks(clearTask);
        if (SensitiveClipboard.clearOwnedClip(getContext(), clipboardMark, allowMissingDescription)) {
            clipboardMark = null;
        }
    }

    private Integer systemBarColor;

    /** The page sends the color of its theme, because Android paints the system bars outside the WebView. */
    @PluginMethod
    public void setSystemBarColor(PluginCall call) {
        String color = call.getString("color", "");
        if (!color.matches("#[0-9a-fA-F]{6}")) {
            call.reject("Invalid system bar color");
            return;
        }
        getActivity().runOnUiThread(() -> {
            systemBarColor = Color.parseColor(color);
            SystemBarColor.paint(getActivity().getWindow(), systemBarColor);
            call.resolve();
        });
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration configuration) {
        super.handleOnConfigurationChanged(configuration);
        // Capacitor paints the bars with its start colors on every change. Paint after it.
        getActivity().getWindow().getDecorView().post(() -> {
            if (systemBarColor != null) SystemBarColor.paint(getActivity().getWindow(), systemBarColor);
        });
        boolean dark = (configuration.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        notifyListeners("nightModeChanged", new JSObject().put("dark", dark));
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
        if (name == null || !name.matches("hirz-[0-9-]+[.]json") ||
            !fileSave.hold(call, "encrypted", text -> text.getBytes(StandardCharsets.UTF_8))) {
            call.reject("Invalid backup");
            return;
        }
        chooseFile(call, name, "application/json");
    }

    /** Saves a decrypted attachment or a template where the user chooses. The WebView itself has no downloads. */
    @PluginMethod
    public void saveFile(PluginCall call) {
        String name = call.getString("name");
        if (name == null || name.isEmpty() || name.length() > 255 || name.contains("/") ||
            !fileSave.hold(call, "data", text -> Base64.decode(text, Base64.DEFAULT))) {
            call.reject("Invalid file");
            return;
        }
        chooseFile(call, name, typeOf(name, call.getString("type", "application/octet-stream")));
    }

    /**
     * The type that Android knows for the end of the name. With another type it does not take ".jpg" for the end, and a
     * second file with the same name becomes "photo.jpg (1)", which no app opens as a picture.
     */
    private static String typeOf(String name, String type) {
        if (!"application/octet-stream".equals(type)) return type;
        String end = name.substring(name.lastIndexOf('.') + 1).toLowerCase(java.util.Locale.ROOT);
        String known = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(end);
        return known == null ? type : known;
    }

    private void chooseFile(PluginCall call, String name, String type) {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(type);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(call, intent, "writeFile");
        } catch (RuntimeException error) {
            fileSave.clear();
            call.reject("The file could not be saved");
        }
    }

    @ActivityCallback
    private void writeFile(PluginCall call, ActivityResult result) {
        Uri target = result.getResultCode() == Activity.RESULT_OK && result.getData() != null ? result.getData().getData() : null;
        if (target == null) {
            fileSave.clear();
            if (call != null) call.resolve(new JSObject().put("saved", false));
            return;
        }
        byte[] bytes = fileSave.take();
        // The page that waited is gone too, so only Android can tell the user.
        if (bytes == null) android.widget.Toast.makeText(getContext(), R.string.file_not_saved, android.widget.Toast.LENGTH_LONG).show();
        execute(() -> {
            try {
                FileSave.write(getContext().getContentResolver(), target, bytes);
            } catch (IOException | RuntimeException error) {
                if (call != null) call.reject("The file could not be saved");
                return;
            }
            if (call != null) call.resolve(new JSObject().put("saved", true));
        });
    }

    static Uri parseContentUri(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        Uri uri = Uri.parse(raw);
        return "content".equals(uri.getScheme()) ? uri : null;
    }

    static Intent buildBackupTreeIntent(Uri initialUri) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION
            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        );
        if (initialUri != null && "content".equals(initialUri.getScheme())
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                Uri target = DocumentsContract.isTreeUri(initialUri)
                    ? DocumentsContract.buildDocumentUriUsingTree(
                        initialUri, DocumentsContract.getTreeDocumentId(initialUri))
                    : initialUri;
                intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, target);
            } catch (IllegalArgumentException ignored) { /* Skip malformed initial URI hint. */ }
        }
        return intent;
    }

    static boolean hasBackupTreePermission(ContentResolver resolver, Uri treeUri) {
        if (resolver == null || treeUri == null) return false;
        List<UriPermission> permissions = resolver.getPersistedUriPermissions();
        for (UriPermission item : permissions) {
            if (treeUri.equals(item.getUri()) && item.isReadPermission() && item.isWritePermission()) {
                return true;
            }
        }
        return false;
    }

    @PluginMethod
    public void chooseBackupDirectory(PluginCall call) {
        Uri initialUri = parseContentUri(call.getString("initialUri"));
        startActivityForResult(call, buildBackupTreeIntent(initialUri), "handleBackupDirectory");
    }

    @ActivityCallback
    private void handleBackupDirectory(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null
                || result.getData().getData() == null) {
            call.resolve(new JSObject().put("canceled", true));
            return;
        }
        Intent data = result.getData();
        Uri treeUri = data.getData();
        if (treeUri == null || !"content".equals(treeUri.getScheme())) {
            call.reject("Invalid backup folder");
            return;
        }
        int takeFlags = data.getFlags()
            & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if (takeFlags == 0) {
            takeFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
        }
        ContentResolver resolver = getContext().getContentResolver();
        try {
            resolver.takePersistableUriPermission(treeUri, takeFlags);
        } catch (SecurityException error) {
            call.reject("Could not persist backup folder permission");
            return;
        }
        if (!hasBackupTreePermission(resolver, treeUri)) {
            call.reject("Could not persist backup folder permission");
            return;
        }
        if (!call.getBoolean("createSubfolder", true)) {
            JSObject directory = new JSObject()
                .put("kind", "android-saf")
                .put("treeUri", treeUri.toString());
            call.resolve(new JSObject().put("canceled", false).put("directory", directory));
            return;
        }
        execute(() -> {
            String folderName = "Hirz-" + UUID.randomUUID();
            try {
                String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId);
                Uri folderUri = DocumentsContract.createDocument(
                    resolver, parentUri, DocumentsContract.Document.MIME_TYPE_DIR, folderName);
                if (folderUri == null) {
                    call.reject("Could not create backup folder");
                    return;
                }
                String folderId = DocumentsContract.getDocumentId(folderUri);
                JSObject directory = new JSObject()
                    .put("kind", "android-saf")
                    .put("treeUri", treeUri.toString())
                    .put("folderId", folderId)
                    .put("folderName", folderName);
                call.resolve(new JSObject().put("canceled", false).put("directory", directory));
            } catch (Exception error) {
                call.reject("Could not create backup folder");
            }
        });
    }

    @PluginMethod
    public void backupDirectoryPermission(PluginCall call) {
        JSObject directory = call.getObject("directory");
        Uri treeUri = parseContentUri(directory == null ? null : directory.optString("treeUri", ""));
        String state = hasBackupTreePermission(getContext().getContentResolver(), treeUri) ? "granted" : "prompt";
        call.resolve(new JSObject().put("state", state));
    }

    @PluginMethod
    public void writeDeviceBackup(PluginCall call) {
        JSObject directory = call.getObject("directory");
        String fileName = call.getString("fileName");
        String encrypted = call.getString("encrypted");
        if (directory == null || !"android-saf".equals(directory.optString("kind", ""))
                || fileName == null || !fileName.matches("hirz-backup-[12][.]json")
                || encrypted == null) {
            call.reject("Invalid backup destination");
            return;
        }
        Uri treeUri = parseContentUri(directory.optString("treeUri", ""));
        String folderName = directory.optString("folderName", "");
        String folderId = directory.optString("folderId", "");
        if (treeUri == null || !folderName.matches("Hirz-[A-Za-z0-9-]+")) {
            call.reject("Invalid backup destination");
            return;
        }
        ContentResolver resolver = getContext().getContentResolver();
        if (!hasBackupTreePermission(resolver, treeUri)) {
            call.reject("Backup folder permission required", "PERMISSION_REQUIRED");
            return;
        }
        execute(() -> {
            try {
                String resolvedFolderId = ensureBackupFolderId(resolver, treeUri, folderId, folderName);
                if (resolvedFolderId == null) {
                    call.reject("The encrypted backup could not be saved");
                    return;
                }
                writeBackupFile(resolver, treeUri, resolvedFolderId, fileName,
                    encrypted.getBytes(StandardCharsets.UTF_8));
                call.resolve(new JSObject().put("saved", true).put("folderId", resolvedFolderId));
            } catch (SecurityException error) {
                call.reject("Backup folder permission required", "PERMISSION_REQUIRED");
            } catch (Exception error) {
                call.reject("The encrypted backup could not be saved");
            }
        });
    }

    private static String ensureBackupFolderId(ContentResolver resolver, Uri treeUri, String folderId, String folderName)
            throws IOException {
        if (folderId != null && !folderId.isEmpty() && isBackupDirectory(resolver, treeUri, folderId)) {
            return folderId;
        }
        String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
        String existing = queryChildDocument(resolver, treeUri, treeDocId, folderName, true);
        if (existing != null) return existing;
        Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId);
        Uri created = DocumentsContract.createDocument(
            resolver, parentUri, DocumentsContract.Document.MIME_TYPE_DIR, folderName);
        return created == null ? null : DocumentsContract.getDocumentId(created);
    }

    private static boolean isBackupDirectory(ContentResolver resolver, Uri treeUri, String docId) {
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
        String[] projection = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor cursor = resolver.query(docUri, projection, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) return false;
            int mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
            return mimeIdx >= 0 && DocumentsContract.Document.MIME_TYPE_DIR.equals(cursor.getString(mimeIdx));
        } catch (SecurityException error) {
            throw error;
        } catch (RuntimeException error) {
            return false;
        }
    }

    private static String queryChildDocument(ContentResolver resolver, Uri treeUri, String parentDocId,
            String displayName, boolean wantDir) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor cursor = resolver.query(childrenUri, projection, null, null, null)) {
            if (cursor == null) return null;
            int idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
            int nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
            int mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
            if (idIdx < 0 || nameIdx < 0 || mimeIdx < 0) return null;
            while (cursor.moveToNext()) {
                String name = cursor.getString(nameIdx);
                String mime = cursor.getString(mimeIdx);
                boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                if (displayName.equals(name) && isDir == wantDir) {
                    return cursor.getString(idIdx);
                }
            }
        }
        return null;
    }

    private static void writeBackupFile(ContentResolver resolver, Uri treeUri, String folderId,
            String fileName, byte[] bytes) throws IOException {
        String existingId = queryChildDocument(resolver, treeUri, folderId, fileName, false);
        if (existingId != null) {
            Uri existingUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, existingId);
            try {
                writeStream(resolver, existingUri, "wt", bytes);
                return;
            } catch (IllegalArgumentException | UnsupportedOperationException | FileNotFoundException ignored) {
                // Some SAF providers do not support "wt" truncation or hold a stale file reference.
                // Recreating this slot is safe because the alternate slot retains the prior snapshot.
                try {
                    DocumentsContract.deleteDocument(resolver, existingUri);
                } catch (Exception deleteError) {
                    // Proceed to create a fresh document when removal is unnecessary or unsupported.
                }
            }
        }
        Uri folderUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, folderId);
        Uri createdUri = DocumentsContract.createDocument(resolver, folderUri, "application/json", fileName);
        if (createdUri == null) throw new IOException("Could not create backup file");
        writeStream(resolver, createdUri, "w", bytes);
    }

    private static void writeStream(ContentResolver resolver, Uri targetUri, String mode, byte[] bytes)
            throws IOException {
        try (OutputStream stream = resolver.openOutputStream(targetUri, mode)) {
            if (stream == null) throw new IOException("Missing backup destination");
            stream.write(bytes);
            stream.flush();
        }
    }
}
