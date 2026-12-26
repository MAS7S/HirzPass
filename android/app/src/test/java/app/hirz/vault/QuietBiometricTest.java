package app.hirz.vault;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import android.content.pm.PackageInfo;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import com.getcapacitor.PluginHandle;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowWebView;

/** Coming back to the app must not ask Android for the biometrics: with Identity Check that can use the location. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class QuietBiometricTest {
    private static final class Library extends ee.forgr.biometric.NativeBiometric {
        void back() { handleOnResume(); }
    }

    /** Robolectric has no service workers, and the app starts its web page with them. */
    @Implements(ServiceWorkerController.class)
    public static class NoServiceWorkers {
        @Implementation
        protected static ServiceWorkerController getInstance() {
            return new ServiceWorkerController() {
                @Override public ServiceWorkerWebSettings getServiceWorkerWebSettings() { return null; }
                @Override public void setServiceWorkerClient(ServiceWorkerClient client) { }
            };
        }
    }

    @Test
    public void comingBackAsksNothing() {
        // Without an app around it, any question to Android fails.
        assertThrows(NullPointerException.class, () -> new Library().back());
        new QuietBiometric().handleOnResume();
    }

    @Test
    @Config(shadows = NoServiceWorkers.class)
    public void theAppUsesTheQuietOne() {
        PackageInfo webView = new PackageInfo();
        webView.packageName = "com.google.android.webview";
        webView.versionName = "140.0.0.0";
        ShadowWebView.setCurrentWebViewPackage(webView);
        PluginHandle used = Robolectric.buildActivity(MainActivity.class).create().get().getBridge().getPlugin("NativeBiometric");
        assertEquals(QuietBiometric.class, used.getPluginClass());
    }
}
