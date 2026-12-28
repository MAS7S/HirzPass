package app.hirz.vault;

import android.content.Context;
import android.util.AttributeSet;
import android.view.KeyEvent;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import androidx.core.graphics.Insets;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.CapacitorWebView;

public final class VaultWebView extends CapacitorWebView {
    public VaultWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
        // The page draws its own scroll mark.
        setVerticalScrollBarEnabled(false);
        setHorizontalScrollBarEnabled(false);
    }

    // The window already ends above the keyboard. A WebView that hears of the keyboard as well takes its height off
    // twice while it opens, and the page can be moved behind it.
    @Override public WindowInsets onApplyWindowInsets(WindowInsets insets) {
        WindowInsets rest = new WindowInsetsCompat.Builder(WindowInsetsCompat.toWindowInsetsCompat(insets, this))
            .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
            .setVisible(WindowInsetsCompat.Type.ime(), false)
            .build().toWindowInsets();
        return super.onApplyWindowInsets(rest == null ? insets : rest);
    }

    // An interface injected with this legacy API cannot identify the caller's
    // origin or frame. Only Capacitor's origin-filtered WebMessageListener is allowed.
    @Override public void addJavascriptInterface(Object object, String name) { }

    @Override public InputConnection onCreateInputConnection(EditorInfo attrs) {
        InputConnection connection = super.onCreateInputConnection(attrs);
        attrs.imeOptions |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
        return connection;
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        // Capacitor interpolates ACTION_MULTIPLE characters into JavaScript.
        // Deliver these as text through the IME connection instead.
        if (event.getAction() == KeyEvent.ACTION_MULTIPLE) {
            String text = event.getCharacters();
            InputConnection connection = onCreateInputConnection(new EditorInfo());
            return text != null && connection != null && connection.commitText(text, 1);
        }
        return super.dispatchKeyEvent(event);
    }
}
