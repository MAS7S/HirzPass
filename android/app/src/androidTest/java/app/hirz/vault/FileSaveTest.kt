package app.hirz.vault

import android.accessibilityservice.AccessibilityService
import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.webkit.WebSettings
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Saves a file of the size of a photo from the page of the real app. */
@RunWith(AndroidJUnit4::class)
class FileSaveTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val database = VaultDatabase.of(context)
    private val size = 1_777 * 1024

    @Before fun start() {
        val version = WebSettings.getDefaultUserAgent(context).substringAfter("Chrome/", "0.").substringBefore('.').toInt()
        assumeTrue("WebView $version is too old", version >= 94)
        database.forget(context)
        database.mode = "off"
    }
    @After fun forget() { database.forget(context); database.mode = "move" }

    private fun waitFor(what: String, seconds: Long = 60, done: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        while (!done()) {
            if (System.nanoTime() > end) throw AssertionError("Not in time: $what")
            Thread.sleep(100)
        }
    }

    private fun ActivityScenario<MainActivity>.page(expression: String): Any = LinkedBlockingQueue<String>().let { result ->
        onActivity { it.bridge.webView.evaluateJavascript(expression, result::add) }
        JSONArray("[${result.poll(60, TimeUnit.SECONDS) ?: throw AssertionError("The page does not answer")}]").get(0)
    }

    /** This page stays open without an account. */
    private fun ActivityScenario<MainActivity>.save() {
        onActivity { it.bridge.webView.loadUrl("https://localhost/auth.html") }
        waitFor("the page") { page("location.pathname + ' ' + document.readyState") == "/auth.html complete" }
        page("""window.saveResult = '';
            Capacitor.nativePromise('HirzDevice', 'saveFile', {
                name: 'photo.jpg', type: 'application/octet-stream',
                data: btoa(Array.from({ length: $size }, (_, at) => String.fromCharCode(at % 251)).join('')),
            }).then(value => { saveResult = 'saved ' + value.saved; }, error => { saveResult = 'failed ' + error.message; }); 0""")
    }

    /** Android stops an app that hands over too much state, and this test with it. */
    @Test fun theAppStaysAliveBehindTheWindow() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.save()
            waitFor("the window") { scenario.state == Lifecycle.State.CREATED }
            Thread.sleep(3000)
            for (tries in 1..5) {
                instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                Thread.sleep(2000)
                if (scenario.state == Lifecycle.State.RESUMED) break
            }
            waitFor("the answer") { scenario.page("saveResult") != "" }
            assertEquals("saved false", scenario.page("saveResult"))
        }
    }

    @Test fun savesEveryByte() {
        val file = File(context.cacheDir, "photo.jpg").apply { writeBytes(ByteArray(0)) }
        val chosen = Intent().setData(FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file))
        val window = Instrumentation.ActivityMonitor(IntentFilter(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            addDataType("image/jpeg") // From the name. With another type a second file is named "photo.jpg (1)".
        }, Instrumentation.ActivityResult(Activity.RESULT_OK, chosen), true)
        instrumentation.addMonitor(window)
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.save()
                waitFor("the answer") { scenario.page("saveResult") != "" }
                assertEquals("saved true", scenario.page("saveResult"))
            }
            assertArrayEquals(ByteArray(size) { (it % 251).toByte() }, file.readBytes())
        } finally {
            instrumentation.removeMonitor(window)
            file.delete()
        }
    }
}
