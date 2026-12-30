import android.util.Base64;
import app.hirz.vault.VaultCore;
import app.hirz.vault.VaultCoreException;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Runs on a phone, without the app, on the classes and the library inside the released APK: R8 may have broken what works in
 * the debug app. scripts/check-release-core.sh starts it. The vaults are made up: tests/fixtures/native-core-web.json.
 *
 * Arguments: FIXTURE works|missing true|false, where the last one is NATIVE_CORE of this build
 */
public class ReleaseCoreCheck {
    private static JSONObject vault;
    private static JSONObject record;

    private static byte[] decode(String text) {
        return Base64.decode(text, Base64.URL_SAFE);
    }

    private static VaultCore open() throws Exception {
        byte[] secret = decode(vault.getString("deviceSecret"));
        VaultCore core = VaultCore.Companion.unlockWithDevice(
            secret, vault.getString("header"), vault.getString("deviceEnvelope"));
        wiped(secret);
        return core;
    }

    private static void wiped(byte[] secret) {
        require(Arrays.equals(secret, new byte[secret.length]), "a secret was not wiped");
    }

    private static void require(boolean condition, String problem) {
        if (!condition) throw new AssertionError(problem);
    }

    private static void read(VaultCore core) throws Exception {
        byte[] text = core.openRecord(record.getString("id"), record.getString("envelope"));
        require(Arrays.equals(text, record.getString("text").getBytes(StandardCharsets.UTF_8)), "wrong contents");
    }

    interface Action {
        void run() throws Exception;
    }

    private static void refused(String message, Action action) throws Exception {
        try {
            action.run();
        } catch (VaultCoreException error) {
            require(message.equals(error.getMessage()), "wrong message: " + error.getMessage());
            return;
        }
        throw new AssertionError("not refused: " + message);
    }

    /** Opens a vault and forgets it. When all places are taken, only `finalize` can make room. */
    private static void openAndForget() throws Exception {
        for (int i = 0; i < 200; i++) {
            try {
                open();
                return;
            } catch (VaultCoreException error) {
                require("too many open vaults".equals(error.getMessage()), "wrong message: " + error.getMessage());
                System.gc();
                System.runFinalization();
                Thread.sleep(20);
            }
        }
        throw new AssertionError("forgotten vaults stay open, so finalize is gone");
    }

    private static void works() throws Exception {
        byte[] password = vault.getString("password").getBytes(StandardCharsets.UTF_8);
        try (VaultCore core = VaultCore.Companion.unlockWithPassword(password, vault.getString("header"))) {
            wiped(password);
            read(core);
            String id = VaultCore.Companion.newRecordId();
            byte[] text = "{\"made\":\"up\"}".getBytes(StandardCharsets.UTF_8);
            byte[] payload = text.clone();
            byte[] opened = core.openRecord(id, core.sealRecord(id, 1, payload));
            wiped(payload);
            require(Arrays.equals(text, opened), "wrong contents after sealing");
            require(core.openRecord(id, core.sealDeletion(id, 2)) == null, "a deletion has contents");
        }
        // Rust makes this exception and finds the class by its name.
        refused("too many open vaults", () -> {
            List<VaultCore> open = new ArrayList<>();
            try {
                for (int i = 0; i < 17; i++) open.add(open());
            } finally {
                for (VaultCore core : open) core.close();
            }
        });
        System.out.println("ok: opens, seals and refuses");

        VaultCore kept = open();
        for (int i = 0; i < 50; i++) openAndForget();
        read(kept);
        System.out.println("ok: finalize closes forgotten vaults");

        // Without the owner argument Java could clean up a vault that is at work, and the call would find it locked.
        AtomicBoolean done = new AtomicBoolean();
        Thread cleaner = new Thread(() -> {
            while (!done.get()) {
                System.gc();
                System.runFinalization();
            }
        });
        cleaner.setDaemon(true);
        cleaner.start();
        int calls = 0;
        long end = System.nanoTime() + 10_000_000_000L;
        while (System.nanoTime() < end) {
            VaultCore core;
            try {
                core = open();
            } catch (VaultCoreException error) {
                require("too many open vaults".equals(error.getMessage()), "wrong message: " + error.getMessage());
                Thread.sleep(2);
                continue;
            }
            // The last call on a vault is the one that needs the owner argument.
            if (calls % 3 == 0) read(core);
            else if (calls % 3 == 1) core.sealRecord(record.getString("id"), 1, new byte[] {1});
            else core.sealDeletion(record.getString("id"), 1);
            calls++;
        }
        done.set(true);
        cleaner.join();
        require(calls > 300, "only " + calls + " calls");
        System.out.println("ok: owner keeps a vault during its call, " + calls + " calls");

        VaultCore.Companion.closeAll();
        refused("vault is locked", () -> read(kept));
        kept.close();
        try (VaultCore core = open()) {
            read(core);
        }
        System.out.println("ok: closeAll");
    }

    private static void missing() throws Exception {
        VaultCore.Companion.closeAll();
        for (int i = 0; i < 3; i++) {
            byte[] secret = decode(vault.getString("deviceSecret"));
            refused("the vault core is missing", () -> VaultCore.Companion.unlockWithDevice(
                secret, vault.getString("header"), vault.getString("deviceEnvelope")));
            wiped(secret);
            byte[] password = vault.getString("password").getBytes(StandardCharsets.UTF_8);
            refused("the vault core is missing", () -> VaultCore.Companion.unlockWithPassword(password, vault.getString("header")));
            wiped(password);
            refused("the vault core is missing", () -> VaultCore.Companion.newRecordId());
            VaultCore.Companion.closeAll();
        }
        System.out.println("ok: no library, only ordinary failures");
    }

    public static void main(String[] arguments) throws Exception {
        byte[] fixture = new byte[(int) new File(arguments[0]).length()];
        try (DataInputStream file = new DataInputStream(new FileInputStream(arguments[0]))) {
            file.readFully(fixture);
        }
        vault = new JSONArray(new String(fixture, StandardCharsets.UTF_8)).getJSONObject(0);
        JSONArray records = vault.getJSONArray("records");
        for (int i = 0; record == null; i++) {
            if (!records.getJSONObject(i).isNull("text")) record = records.getJSONObject(i);
        }
        boolean works = arguments[1].equals("works");
        // Without the library, or with the switch off, the released app goes on with the copy in NativeVault.
        boolean on = Boolean.parseBoolean(arguments[2]);
        require(VaultCore.Companion.usable() == (on && works), "usable is wrong, the switch is " + (on ? "on" : "off"));
        if (works) works();
        else missing();
        System.out.println("PASSED");
        System.exit(0);
    }
}
