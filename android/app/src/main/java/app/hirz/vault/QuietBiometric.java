package app.hirz.vault;

import com.getcapacitor.annotation.CapacitorPlugin;
import ee.forgr.biometric.NativeBiometric;

/**
 * The library asks Android for the biometrics on every return to the app, for an event that HirzPass does not use.
 * With Identity Check on, that can make Android look up the place of the phone. Everything else stays the same.
 */
@CapacitorPlugin(name = "NativeBiometric")
public final class QuietBiometric extends NativeBiometric {
    @Override
    protected void handleOnResume() { }
}
