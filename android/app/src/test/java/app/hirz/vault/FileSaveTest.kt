package app.hirz.vault

import android.content.ContentProvider
import android.content.ContentValues
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.Base64
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** A place for files, as the window of Android gives it. */
class SavePlace : ContentProvider() {
    lateinit var file: File
    var modes = listOf("wt", "w")
    var deleted = false

    override fun onCreate() = true
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r" && mode !in modes) throw FileNotFoundException(mode)
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode))
    }
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        if (method == "android:deleteDocument") deleted = file.delete()
        return Bundle()
    }
    override fun getType(uri: Uri) = "application/octet-stream"
    override fun query(uri: Uri, columns: Array<String>?, where: String?, values: Array<String>?, order: String?) = null
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun delete(uri: Uri, where: String?, values: Array<String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, where: String?, with: Array<String>?) = 0
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class FileSaveTest {
    private val context = RuntimeEnvironment.getApplication()
    private val target = Uri.parse("content://app.hirz.test/document/photo")
    private val photo = ByteArray(1_777 * 1024) { (it * 31 + it / 251).toByte() }
    private lateinit var place: SavePlace

    @Before fun choose() {
        place = Robolectric.setupContentProvider(SavePlace::class.java, "app.hirz.test")
        place.file = File(context.cacheDir, "photo.jpg").apply { writeBytes(ByteArray(0)) }
    }

    private fun call(data: String?) = PluginCall(null, "HirzDevice", "1", "saveFile",
        JSObject().put("name", "photo.jpg").apply { if (data != null) put("data", data) })
    private val decoder = FileSave.Decoder { Base64.getDecoder().decode(it) }
    private fun fails(bytes: ByteArray?) = assertThrows(IOException::class.java) { FileSave.write(context.contentResolver, target, bytes) }

    @Test fun theContentLeavesTheCallAndArrivesWhole() {
        val save = FileSave()
        val call = call(Base64.getEncoder().encodeToString(photo))
        assertTrue(save.hold(call, "data", decoder))
        // Capacitor saves this text in the state of the app.
        assertEquals("{\"name\":\"photo.jpg\"}", call.data.toString())
        FileSave.write(context.contentResolver, target, save.take())
        assertArrayEquals(photo, place.file.readBytes())
        assertNull(save.take())
    }

    @Test fun onlyOneFileWaits() {
        val save = FileSave()
        assertFalse(save.hold(call(null), "data", decoder))
        assertFalse(save.hold(call("not base64!"), "data", decoder))
        assertTrue(save.hold(call("AQID"), "data", decoder))
        assertFalse(save.hold(call("BAUG"), "data", decoder))
        assertArrayEquals(byteArrayOf(1, 2, 3), save.take())
        assertTrue(save.hold(call("BAUG"), "data", decoder))
        save.clear()
        assertNull(save.take())
    }

    @Test fun replacesALongerFile() {
        place.file.writeText("something longer")
        FileSave.write(context.contentResolver, target, "short".toByteArray())
        assertEquals("short", place.file.readText())
    }

    @Test fun savesInAPlaceWithOnlyThePlainMode() {
        place.modes = listOf("w")
        FileSave.write(context.contentResolver, target, "text".toByteArray())
        assertEquals("text", place.file.readText())
    }

    @Test fun leavesNoEmptyFile() {
        fails(null)
        assertTrue(place.deleted)
    }

    @Test fun keepsAnOlderFileThatWasNotTouched() {
        place.file.writeText("older")
        fails(null)
        place.modes = emptyList()
        fails("new".toByteArray())
        assertFalse(place.deleted)
        assertEquals("older", place.file.readText())
    }
}
