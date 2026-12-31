package app.hirz.vault;

import android.os.Bundle;
import android.graphics.Color;
import android.view.WindowManager;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private boolean abortIfTampered() {
        if (!BuildConfig.DEBUG && !AppIntegrity.verify(this)) {
            FillMemory.INSTANCE.clear();
            finishAndRemoveTask();
            android.os.Process.killProcess(android.os.Process.myPid());
            return true;
        }
        return false;
    }

    @Override
    protected void load() {
        if (abortIfTampered()) return;
        config = com.getcapacitor.CapConfig.loadDefault(this);
        String[] navigation = config.getAllowNavigation();
        if (!"https".equals(config.getAndroidScheme()) || !"localhost".equals(config.getHostname())
                || config.getServerUrl() != null || (navigation != null && navigation.length != 0)
                || config.isUsingLegacyBridge()) {
            throw new IllegalStateException("Vault bridge requires the local origin");
        }
        registerPlugin(QuietBiometric.class); // Only here: the last one with a name counts, and the libraries were just added.
        super.load();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        if (abortIfTampered()) return;
        registerPlugin(HirzGooglePlugin.class);
        registerPlugin(HirzDevicePlugin.class);
        registerPlugin(HirzStorePlugin.class);
        registerPlugin(HirzSyncPlugin.class);
        super.onCreate(savedInstanceState);
        ComponentExposure.INSTANCE.syncAll(this);
        // Capacitor reserves the system insets on the decor view outside the WebView.
        getWindow().getDecorView().setBackgroundColor(Color.BLACK);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (getClass() == MainActivity.class) {
            getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (getBridge() != null) getBridge().triggerWindowJSEvent("hirz-android-back");
                }
            });
        }
    }

    @Override
    public void onStop() {
        FillMemory.INSTANCE.clear();
        super.onStop();
    }

    @Override
    public void onDestroy() {
        FillMemory.INSTANCE.clear();
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) SensitiveClipboard.clearExpired(this, true);
        if (!hasFocus || getBridge() == null) return;
        com.getcapacitor.PluginHandle handle = getBridge().getPlugin("HirzDevice");
        if (handle != null && handle.getInstance() instanceof HirzDevicePlugin device) {
            device.clearExpiredClipboard();
        }
    }
}
