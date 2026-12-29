package app.hirz.vault

import android.content.Context
import android.util.Log
import android.webkit.WebSettings
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Runs tests/vault-store/checks.js in the page of the real app, with its IndexedDB, its bridge and its database. */
@RunWith(AndroidJUnit4::class)
class VaultStoreTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val database = VaultDatabase.of(context)
    @After fun forget() { database.forget(context); database.mode = "move" }

    private fun waitForMove() {
        val notes = context.getSharedPreferences(VaultDatabase.NOTES, Context.MODE_PRIVATE)
        repeat(600) { if (notes.getString("state", null) == "active") return; Thread.sleep(100) }
        throw AssertionError("The app did not open its vaults")
    }

    @Test fun followsTheSameRulesInTheRealApp() {
        // Older ones cannot run the app itself.
        val version = WebSettings.getDefaultUserAgent(context).substringAfter("Chrome/", "0.").substringBefore('.').toInt()
        assumeTrue("WebView $version is too old", version >= 94)
        val script = InstrumentationRegistry.getInstrumentation().context.assets.open("store-checks.js").bufferedReader().use { it.readText() }
        database.forget(context)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            waitForMove()
            fun page(expression: String): Any = LinkedBlockingQueue<String>().let { result ->
                scenario.onActivity { it.bridge.webView.evaluateJavascript(expression, result::add) }
                JSONArray("[${result.poll(60, TimeUnit.SECONDS) ?: throw AssertionError("The page does not answer")}]").get(0)
            }
            // Without an account the app leaves its first page for this one at any moment. This one stays, and opens no vaults.
            scenario.onActivity { it.bridge.webView.loadUrl("https://localhost/auth.html") }
            val opened = System.nanoTime()
            while (page("location.pathname + ' ' + document.readyState") != "/auth.html complete") {
                if (System.nanoTime() - opened > TimeUnit.SECONDS.toNanos(60)) throw AssertionError("The page for the checks did not open")
                Thread.sleep(50)
            }
            // The app lets nothing be added to its page that the page could call. So the page leaves its wishes in a list.
            page("""window.storeControl = {
                wishes: [],
                wish(...parts) { return new Promise(done => { this.done = done; this.wishes.push(parts); }); },
                reset(mode) { return this.wish('reset', mode); },
                mode(mode) { return this.wish('mode', mode); },
            }; 0""")
            page("$script\nwindow.storeChecks = storeChecks; 0")
            fun ask(expression: String): Any {
                page("Promise.resolve($expression).catch(error => '' + error).then(value => storeControl.wishes.push(['answer', value])); 0")
                val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(240)
                while (System.nanoTime() < end) {
                    val next = page("window.storeControl ? storeControl.wishes.shift() ?? 0 : 'gone'")
                    if (next == "gone") throw AssertionError("The page changed to ${page("location.pathname")} during $expression")
                    val wish = next as? JSONArray
                    if (wish == null) { Thread.sleep(5); continue }
                    if (wish.getString(0) == "answer") return wish.get(1)
                    if (wish.getString(0) == "reset") database.forget(context)
                    database.mode = wish.getString(1)
                    page("storeControl.done(); 0")
                }
                throw AssertionError("No answer to $expression")
            }
            val names = ask("storeChecks.names") as JSONArray
            assertTrue(names.length() > 10)
            val problems = (0 until names.length()).map(names::getString).associateWith {
                val start = System.nanoTime()
                val problem = ask("storeChecks.run('$it')").toString()
                Log.i("VaultStoreTest", "$it: ${problem.ifEmpty { "passed" }} (${(System.nanoTime() - start) / 1_000_000} ms)")
                problem
            }
            Log.i("VaultStoreTest", "Android ${android.os.Build.VERSION.SDK_INT}, WebView $version, milliseconds: ${ask("storeChecks.speed()")}")
            assertEquals("", problems.filterValues { it.isNotEmpty() }.entries.joinToString("\n"))
        }
    }
}
