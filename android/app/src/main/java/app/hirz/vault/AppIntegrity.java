package app.hirz.vault;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.content.res.AssetManager;
import android.os.Build;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

final class AppIntegrity {
    private static final String ASSETS_ROOT = "public";
    private static final int BUFFER_SIZE = 8192;

    interface AssetReader {
        String[] list(String path) throws IOException;
        InputStream open(String path) throws IOException;
    }

    private AppIntegrity() {
    }

    static boolean verify(Context context) {
        if (context == null || !BuildConfig.APPLICATION_ID.equals(context.getPackageName())) {
            return false;
        }
        if (!verifySigningCertificate(context, BuildConfig.EXPECTED_SIGNING_CERT_SHA256)) {
            return false;
        }
        return verifyAssetsIntegrity(context.getAssets(), BuildConfig.EXPECTED_ASSETS_SHA256);
    }

    static byte[] parseSha256Hex(String hex) {
        if (hex == null) {
            return null;
        }
        String normalized = hex.trim();
        if (normalized.length() != 64) {
            return null;
        }
        byte[] out = new byte[32];
        for (int i = 0; i < 32; i++) {
            int hi = Character.digit(normalized.charAt(i * 2), 16);
            int lo = Character.digit(normalized.charAt(i * 2 + 1), 16);
            if (hi < 0 || lo < 0) {
                return null;
            }
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    static boolean verifySigningCertificate(Context context, String expectedSha256Hex) {
        byte[] expected = parseSha256Hex(expectedSha256Hex);
        if (context == null || expected == null) {
            return false;
        }
        try {
            PackageManager pm = context.getPackageManager();
            String pkg = context.getPackageName();
            if (pm == null || pkg == null) {
                return false;
            }
            byte[] certBytes = readSingleSignerBytes(pm, pkg);
            if (certBytes == null) {
                return false;
            }
            byte[] actual = MessageDigest.getInstance("SHA-256").digest(certBytes);
            return MessageDigest.isEqual(actual, expected);
        } catch (Exception e) {
            return false;
        }
    }

    private static byte[] readSingleSignerBytes(PackageManager pm, String pkg)
            throws PackageManager.NameNotFoundException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageInfo info;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                info = pm.getPackageInfo(
                        pkg, PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES));
            } else {
                @SuppressWarnings("deprecation")
                PackageInfo legacyInfo = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES);
                info = legacyInfo;
            }
            SigningInfo signingInfo = info != null ? info.signingInfo : null;
            if (signingInfo == null || signingInfo.hasMultipleSigners()) {
                return null;
            }
            Signature[] signers = signingInfo.getApkContentsSigners();
            if (signers == null || signers.length != 1 || signers[0] == null) {
                return null;
            }
            return signers[0].toByteArray();
        }

        @SuppressWarnings("deprecation")
        PackageInfo info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES);
        @SuppressWarnings("deprecation")
        Signature[] signatures = info != null ? info.signatures : null;
        if (signatures == null || signatures.length != 1 || signatures[0] == null) {
            return null;
        }
        return signatures[0].toByteArray();
    }

    static boolean verifyAssetsIntegrity(AssetManager assets, String expectedSha256Hex) {
        if (assets == null) {
            return false;
        }
        return verifyAssetsIntegrity(assetReader(assets), expectedSha256Hex);
    }

    static boolean verifyAssetsIntegrity(AssetReader assets, String expectedSha256Hex) {
        byte[] expected = parseSha256Hex(expectedSha256Hex);
        if (assets == null || expected == null) {
            return false;
        }
        byte[] actual = computeAssetsIntegrityDigest(assets);
        return actual != null && MessageDigest.isEqual(actual, expected);
    }

    static byte[] computeAssetsIntegrityDigest(AssetManager assets) {
        if (assets == null) {
            return null;
        }
        return computeAssetsIntegrityDigest(assetReader(assets));
    }

    static byte[] computeAssetsIntegrityDigest(AssetReader assets) {
        if (assets == null) {
            return null;
        }
        try {
            List<String> paths = new ArrayList<>();
            collectAssetPaths(assets, ASSETS_ROOT, "", paths);
            Collections.sort(paths);

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[BUFFER_SIZE];
            byte[] len4 = new byte[4];
            byte[] len8 = new byte[8];
            int hashedFiles = 0;

            for (String relPath : paths) {
                String assetPath = ASSETS_ROOT + "/" + relPath;
                long size = 0L;
                try (InputStream in = assets.open(assetPath)) {
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        size += read;
                    }
                } catch (FileNotFoundException emptyDir) {
                    continue;
                }

                byte[] pathBytes = relPath.getBytes(StandardCharsets.UTF_8);
                writeUInt32BE(len4, pathBytes.length);
                digest.update(len4);
                digest.update(pathBytes);
                writeUInt64BE(len8, size);
                digest.update(len8);

                try (InputStream in = assets.open(assetPath)) {
                    long remaining = size;
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        digest.update(buffer, 0, read);
                        remaining -= read;
                    }
                    if (remaining != 0L) {
                        return null;
                    }
                }
                hashedFiles++;
            }

            return hashedFiles > 0 ? digest.digest() : null;
        } catch (Exception e) {
            return null;
        }
    }

    private static AssetReader assetReader(AssetManager assets) {
        return new AssetReader() {
            @Override
            public String[] list(String path) throws IOException {
                return assets.list(path);
            }

            @Override
            public InputStream open(String path) throws IOException {
                return assets.open(path);
            }
        };
    }

    private static void collectAssetPaths(
            AssetReader assets, String assetDir, String relPrefix, List<String> out) throws IOException {
        String[] children = assets.list(assetDir);
        if (children == null || children.length == 0) {
            return;
        }
        for (String child : children) {
            if (child == null || child.isEmpty() || ".".equals(child) || "..".equals(child)) {
                continue;
            }
            String childAssetPath = assetDir + "/" + child;
            String childRelPath = relPrefix.isEmpty() ? child : relPrefix + "/" + child;
            String[] grandChildren = assets.list(childAssetPath);
            if (grandChildren != null && grandChildren.length > 0) {
                collectAssetPaths(assets, childAssetPath, childRelPath, out);
            } else {
                out.add(childRelPath);
            }
        }
    }

    private static void writeUInt32BE(byte[] out, int value) {
        out[0] = (byte) (value >>> 24);
        out[1] = (byte) (value >>> 16);
        out[2] = (byte) (value >>> 8);
        out[3] = (byte) value;
    }

    private static void writeUInt64BE(byte[] out, long value) {
        out[0] = (byte) (value >>> 56);
        out[1] = (byte) (value >>> 48);
        out[2] = (byte) (value >>> 40);
        out[3] = (byte) (value >>> 32);
        out[4] = (byte) (value >>> 24);
        out[5] = (byte) (value >>> 16);
        out[6] = (byte) (value >>> 8);
        out[7] = (byte) value;
    }
}
