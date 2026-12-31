package app.hirz.vault;

import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;

/** The login page of another app. It runs in a process of its own, where only the classes of Android and Java are. */
public class OtherAppLogin extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.addView(field(View.AUTOFILL_HINT_USERNAME, InputType.TYPE_CLASS_TEXT));
        layout.addView(field(View.AUTOFILL_HINT_PASSWORD, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD));
        Button button = new Button(this);
        button.setText("Sign in to the other app");
        button.setOnClickListener(view -> finish());
        layout.addView(button);
        setContentView(layout);
    }

    private EditText field(String name, int type) {
        EditText field = new EditText(this);
        field.setId(View.generateViewId());
        field.setHint(name);
        field.setInputType(type);
        field.setAutofillHints(name);
        return field;
    }
}
