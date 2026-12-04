package app.hirz.vault;

import android.os.CancellationSignal;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

@CapacitorPlugin(name = "HirzGoogle")
public final class HirzGooglePlugin extends Plugin {
    private CancellationSignal pending;

    @PluginMethod
    public void signIn(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (pending != null) {
                call.reject("Google sign-in is already open", "google/busy");
                return;
            }
            String clientId = getContext().getString(R.string.default_web_client_id);
            GetCredentialRequest request = new GetCredentialRequest.Builder()
                .addCredentialOption(new GetSignInWithGoogleOption.Builder(clientId).build())
                .build();
            pending = new CancellationSignal();
            CredentialManager.create(getActivity()).getCredentialAsync(
                getActivity(), request, pending, getActivity()::runOnUiThread,
                new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                    @Override public void onResult(GetCredentialResponse result) {
                        pending = null;
                        if (!(result.getCredential() instanceof CustomCredential credential)
                            || !GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(credential.getType())) {
                            call.reject("Google did not return an identity token", "google/credential");
                            return;
                        }
                        try {
                            String token = GoogleIdTokenCredential.createFrom(credential.getData()).getIdToken();
                            call.resolve(new JSObject().put("idToken", token));
                        } catch (RuntimeException error) {
                            call.reject("Google returned an invalid credential", "google/credential");
                        }
                    }

                    @Override public void onError(GetCredentialException error) {
                        pending = null;
                        if (error instanceof GetCredentialCancellationException) {
                            call.reject("Google sign-in was canceled", "auth/popup-closed-by-user");
                        } else {
                            call.reject("Google sign-in could not finish", "google/failed");
                        }
                    }
                });
        });
    }

    @Override protected void handleOnDestroy() {
        if (pending != null) pending.cancel();
    }
}
