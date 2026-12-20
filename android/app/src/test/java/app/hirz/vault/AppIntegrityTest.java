package app.hirz.vault;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.pm.PackageInfo;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import java.io.ByteArrayInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.shadow.api.Shadow;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowPackageManager;
import org.robolectric.shadows.ShadowSigningInfo;

@RunWith(RobolectricTestRunner.class)
public class AppIntegrityTest {
    private static final String PARITY_VECTOR_SHA256 =
            "80dafcfe522704aa357755595147291b2bca9d3ccc9330398bae601d53411e45";

    @Test
    @Config(sdk = {34})
    public void parseSha256HexAccepts64HexCharsAndRejectsInvalidInput() {
        byte[] parsed = AppIntegrity.parseSha256Hex(PARITY_VECTOR_SHA256);
        assertNotNull(parsed);
        assertEquals(32, parsed.length);
        assertArrayEquals(parsed, AppIntegrity.parseSha256Hex(PARITY_VECTOR_SHA256.toUpperCase(Locale.ROOT)));
        assertArrayEquals(parsed, AppIntegrity.parseSha256Hex("  " + PARITY_VECTOR_SHA256 + "\n"));

        assertNull(AppIntegrity.parseSha256Hex(null));
        assertNull(AppIntegrity.parseSha256Hex(""));
        assertNull(AppIntegrity.parseSha256Hex("   "));
        assertNull(AppIntegrity.parseSha256Hex(PARITY_VECTOR_SHA256.substring(0, 63)));
        assertNull(AppIntegrity.parseSha256Hex(PARITY_VECTOR_SHA256 + "0"));
        assertNull(AppIntegrity.parseSha256Hex("z" + PARITY_VECTOR_SHA256.substring(1)));
    }

    @Test
    @Config(sdk = {34})
    public void computeAssetsDigestMatchesJsParityVectorAndDetectsTampering() {
        Map<String, String[]> dirs = new LinkedHashMap<>();
        dirs.put("public", new String[] {"sub", "empty-dir", "a.txt"});
        dirs.put("public/sub", new String[] {"b.bin"});
        dirs.put("public/empty-dir", new String[0]);

        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("public/a.txt", "hello".getBytes(StandardCharsets.UTF_8));
        files.put("public/sub/b.bin", new byte[] {0x00, 0x01, (byte) 0xff});

        AppIntegrity.AssetReader validAssets = memoryAssets(dirs, files);
        byte[] digest = AppIntegrity.computeAssetsIntegrityDigest(validAssets);
        assertNotNull(digest);
        assertEquals(PARITY_VECTOR_SHA256, toHex(digest));
        assertTrue(AppIntegrity.verifyAssetsIntegrity(validAssets, PARITY_VECTOR_SHA256));

        // Tampered file content fails verification.
        Map<String, byte[]> tamperedContent = new LinkedHashMap<>(files);
        tamperedContent.put("public/a.txt", "hello!".getBytes(StandardCharsets.UTF_8));
        assertFalse(AppIntegrity.verifyAssetsIntegrity(memoryAssets(dirs, tamperedContent), PARITY_VECTOR_SHA256));

        // Extra injected asset fails verification.
        Map<String, String[]> extraDirs = new LinkedHashMap<>(dirs);
        extraDirs.put("public", new String[] {"sub", "empty-dir", "a.txt", "injected.js"});
        Map<String, byte[]> extraFiles = new LinkedHashMap<>(files);
        extraFiles.put("public/injected.js", "alert(1)".getBytes(StandardCharsets.UTF_8));
        assertFalse(AppIntegrity.verifyAssetsIntegrity(memoryAssets(extraDirs, extraFiles), PARITY_VECTOR_SHA256));

        // Missing/empty expected hash or empty asset tree fails closed.
        assertFalse(AppIntegrity.verifyAssetsIntegrity(validAssets, ""));
        assertFalse(AppIntegrity.verifyAssetsIntegrity(validAssets, "invalid"));
        assertNull(AppIntegrity.computeAssetsIntegrityDigest(memoryAssets(Map.of("public", new String[0]), Map.of())));
        assertFalse(AppIntegrity.verifyAssetsIntegrity(
                RuntimeEnvironment.getApplication().getAssets(), ""));
        assertFalse(AppIntegrity.verifyAssetsIntegrity(
                RuntimeEnvironment.getApplication().getAssets(), PARITY_VECTOR_SHA256));
    }

    @Test
    @Config(sdk = {34})
    public void computeAssetsDigestSortsDeterministicallyByUtf16CodeUnit() {
        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("public/assets/z.js", "1".getBytes(StandardCharsets.UTF_8));
        files.put("public/assets-2/z.js", "2".getBytes(StandardCharsets.UTF_8));
        files.put("public/B.txt", "3".getBytes(StandardCharsets.UTF_8));
        files.put("public/a.txt", "4".getBytes(StandardCharsets.UTF_8));

        Map<String, String[]> dirsForward = Map.of(
                "public", new String[] {"assets", "assets-2", "B.txt", "a.txt"},
                "public/assets", new String[] {"z.js"},
                "public/assets-2", new String[] {"z.js"});
        Map<String, String[]> dirsReverse = Map.of(
                "public", new String[] {"a.txt", "B.txt", "assets-2", "assets"},
                "public/assets", new String[] {"z.js"},
                "public/assets-2", new String[] {"z.js"});

        byte[] forward = AppIntegrity.computeAssetsIntegrityDigest(memoryAssets(dirsForward, files));
        byte[] reverse = AppIntegrity.computeAssetsIntegrityDigest(memoryAssets(dirsReverse, files));
        assertNotNull(forward);
        assertArrayEquals(forward, reverse);
    }

    @Test
    @Config(sdk = {34})
    public void verifySigningCertificateMatchesSingleSignerAndRejectsTamperingOnApi34() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        byte[] certBytes = "hirz-release-cert-api34".getBytes(StandardCharsets.UTF_8);
        String expectedHex = sha256Hex(certBytes);

        PackageInfo pkgInfo = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        SigningInfo signingInfo = new SigningInfo();
        ShadowSigningInfo shadowSigningInfo = (ShadowSigningInfo) Shadow.extract(signingInfo);
        shadowSigningInfo.setSignatures(new Signature[] {new Signature(certBytes)});
        pkgInfo.signingInfo = signingInfo;
        ((ShadowPackageManager) Shadow.extract(context.getPackageManager())).installPackage(pkgInfo);

        assertTrue(AppIntegrity.verifySigningCertificate(context, expectedHex));
        assertTrue(AppIntegrity.verifySigningCertificate(context, expectedHex.toUpperCase(Locale.ROOT)));
        assertFalse(AppIntegrity.verifySigningCertificate(context, flipFirstHexChar(expectedHex)));
        assertFalse(AppIntegrity.verifySigningCertificate(context, ""));
        assertFalse(AppIntegrity.verifySigningCertificate(context, "bad"));

        // Multiple signers must be rejected.
        shadowSigningInfo.setSignatures(new Signature[] {
            new Signature(certBytes), new Signature(new byte[] {0x01, 0x02, 0x03})
        });
        assertFalse(AppIntegrity.verifySigningCertificate(context, expectedHex));
    }

    @Test
    @Config(sdk = {27})
    @SuppressWarnings("deprecation")
    public void verifySigningCertificateMatchesSingleSignerAndRejectsTamperingOnApi27() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        byte[] certBytes = "hirz-release-cert-api27".getBytes(StandardCharsets.UTF_8);
        String expectedHex = sha256Hex(certBytes);

        PackageInfo pkgInfo = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        pkgInfo.signatures = new Signature[] {new Signature(certBytes)};
        ((ShadowPackageManager) Shadow.extract(context.getPackageManager())).installPackage(pkgInfo);

        assertTrue(AppIntegrity.verifySigningCertificate(context, expectedHex));
        assertFalse(AppIntegrity.verifySigningCertificate(context, flipFirstHexChar(expectedHex)));
        assertFalse(AppIntegrity.verifySigningCertificate(context, ""));

        pkgInfo.signatures = new Signature[] {
            new Signature(certBytes), new Signature(new byte[] {0x04, 0x05})
        };
        ((ShadowPackageManager) Shadow.extract(context.getPackageManager())).installPackage(pkgInfo);
        assertFalse(AppIntegrity.verifySigningCertificate(context, expectedHex));
    }

    @Test
    @Config(sdk = {34})
    public void debugBuildFlagAndVerifyFailClosedBehavior() {
        assertTrue(BuildConfig.DEBUG);
        Context context = RuntimeEnvironment.getApplication();
        // Debug unit tests have empty EXPECTED_* BuildConfig fields, so AppIntegrity.verify fails closed.
        assertFalse(AppIntegrity.verify(context));
        assertFalse(AppIntegrity.verify(null));

        Context repackaged = new ContextWrapper(context) {
            @Override
            public String getPackageName() {
                return "app.hirz.repackaged";
            }
        };
        assertFalse(AppIntegrity.verify(repackaged));
    }

    private static AppIntegrity.AssetReader memoryAssets(Map<String, String[]> dirs, Map<String, byte[]> files) {
        return new AppIntegrity.AssetReader() {
            @Override
            public String[] list(String path) {
                return dirs.getOrDefault(path, new String[0]);
            }

            @Override
            public InputStream open(String path) throws IOException {
                byte[] data = files.get(path);
                if (data == null) {
                    throw new FileNotFoundException(path);
                }
                return new ByteArrayInputStream(data);
            }
        };
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        return toHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >>> 4) & 0x0f, 16));
            sb.append(Character.forDigit(b & 0x0f, 16));
        }
        return sb.toString();
    }

    private static String flipFirstHexChar(String hex) {
        char flipped = hex.charAt(0) == '0' ? '1' : '0';
        return flipped + hex.substring(1);
    }
}
