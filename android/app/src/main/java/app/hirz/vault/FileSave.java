package app.hirz.vault;

import android.content.ContentResolver;
import android.net.Uri;
import android.provider.DocumentsContract;
import com.getcapacitor.PluginCall;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Arrays;

/**
 * Keeps the content of a file while the user chooses where to save it.
 *
 * Capacitor puts the data of the call that opened a window into the saved state of the app, twice. Android stops an app
 * whose state is larger than about 1 MB, and the window had then already made an empty file. The state also leaves the
 * app, and a decrypted file must not. So the content is taken out of the call and stays only here.
 */
final class FileSave {
    interface Decoder { byte[] decode(String text); }

    private byte[] waiting;

    /** Moves the content out of the call. False if there is none, or if another file still waits for its place. */
    synchronized boolean hold(PluginCall call, String field, Decoder decoder) {
        String text = call.getString(field);
        call.getData().remove(field);
        if (text == null || waiting != null) return false;
        try {
            waiting = decoder.decode(text);
        } catch (IllegalArgumentException error) {
            return false;
        }
        return true;
    }

    /** The content, only once. Null if Android closed the app while the window was open. */
    synchronized byte[] take() {
        byte[] bytes = waiting;
        waiting = null;
        return bytes;
    }

    synchronized void clear() {
        if (waiting != null) Arrays.fill(waiting, (byte) 0);
        waiting = null;
    }

    /** Writes the whole file, or removes what the window has made. Without content there is nothing to write. */
    static void write(ContentResolver resolver, Uri target, byte[] bytes) throws IOException {
        boolean opened = false;
        try {
            if (bytes == null) throw new IOException("The content is gone");
            try (OutputStream stream = open(resolver, target)) {
                opened = true;
                stream.write(bytes);
                stream.flush();
            }
        } catch (IOException | RuntimeException error) {
            // The user may have chosen an older file. It stays, unless its content was already replaced.
            if (opened || isEmpty(resolver, target)) delete(resolver, target);
            throw error;
        } finally {
            if (bytes != null) Arrays.fill(bytes, (byte) 0);
        }
    }

    private static OutputStream open(ContentResolver resolver, Uri target) throws IOException {
        OutputStream stream;
        try {
            stream = resolver.openOutputStream(target, "wt"); // "w" alone can leave the end of a longer, older file.
        } catch (IllegalArgumentException | UnsupportedOperationException | FileNotFoundException error) {
            stream = resolver.openOutputStream(target, "w"); // Not every place knows "wt".
        }
        if (stream == null) throw new IOException("Missing destination");
        return stream;
    }

    private static boolean isEmpty(ContentResolver resolver, Uri target) {
        try (InputStream stream = resolver.openInputStream(target)) {
            return stream != null && stream.read() == -1;
        } catch (IOException | RuntimeException error) {
            return false;
        }
    }

    private static void delete(ContentResolver resolver, Uri target) {
        try {
            DocumentsContract.deleteDocument(resolver, target);
        } catch (IOException | RuntimeException ignored) {
            // Not every place can delete. The user hears that the file was not saved.
        }
    }
}
