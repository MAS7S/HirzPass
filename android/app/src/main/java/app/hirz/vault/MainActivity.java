package app.hirz.vault;

import android.os.Bundle;
import android.view.WindowManager;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(HirzGooglePlugin.class);
        registerPlugin(HirzDevicePlugin.class);
        super.onCreate(savedInstanceState);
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
