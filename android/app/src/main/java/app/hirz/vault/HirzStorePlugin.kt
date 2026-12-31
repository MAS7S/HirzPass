package app.hirz.vault

import androidx.lifecycle.Lifecycle
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.Executors
import org.json.JSONObject

/** Lets web/src/storage/android-store.js use the database of the vaults. Only sealed rows pass through here. */
@CapacitorPlugin(name = "HirzStore")
class HirzStorePlugin : Plugin() {
    @PluginMethod fun open(call: PluginCall) = answer(call) {
        // Only the app itself moves the vaults. A window that fills a login must open at once.
        it.open(this, call.getBoolean("move", false) == true && activity?.javaClass == MainActivity::class.java)
    }

    @PluginMethod fun begin(call: PluginCall) = answer(call) { JSONObject().put("token", it.begin(this)) }

    @PluginMethod fun stage(call: PluginCall) = done(call) { it.stage(call.text("token"), call.getArray("changes")) }

    @PluginMethod fun staged(call: PluginCall) = answer(call) { it.staged(call.text("token"), call.data.getLong("after")) }

    @PluginMethod fun finishMove(call: PluginCall) = done(call) { it.finishMove(call.text("token"), call.getObject("counts")) }

    @PluginMethod fun finishBack(call: PluginCall) = done(call) { it.finishBack(call.text("token"), call.data.getLong("revision")) }

    @PluginMethod fun cancel(call: PluginCall) = done(call) { it.cancel(call.text("token")) }

    @PluginMethod fun discard(call: PluginCall) = done(call) { it.discard() }

    @PluginMethod fun status(call: PluginCall) = answer(call) { JSONObject().put("revision", it.revision()) }

    @PluginMethod fun load(call: PluginCall) = answer(call, { it.prepareNext() }) {
        it.load(call.text("table"), call.getString("profile"), call.data.getInt("from"))
    }

    @PluginMethod fun apply(call: PluginCall) = answer(call, {
        // The app has just left the screen, and Android can stop the page before it uploads this change.
        if (activity?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) != true) BackgroundSync.request(context)
    }) {
        it.apply(call.data.getLong("base"), call.getArray("changes", null), call.getString("token"))
    }

    override fun handleOnDestroy() {
        val database = VaultDatabase.of(context)
        thread.execute { database.leave(this) }
    }

    private fun PluginCall.text(name: String) = data.getString(name) ?: throw VaultDatabaseException("$name is missing")

    private fun done(call: PluginCall, work: (VaultDatabase) -> Unit) = answer(call) { work(it); JSONObject() }

    /** The plugins of Capacitor share one thread, which the database must not hold up. The page waits until it gets an answer. */
    private fun answer(call: PluginCall, after: (VaultDatabase) -> Unit = {}, work: (VaultDatabase) -> JSONObject) = thread.execute {
        try {
            call.resolve(JSObject.fromJSONObject(work(VaultDatabase.of(context))))
        } catch (error: Throwable) {
            call.reject("The storage of the vaults did not answer", error.javaClass.simpleName)
            return@execute
        }
        try { after(VaultDatabase.of(context)) } catch (_: Throwable) { /* The page has its answer, and its next call tells what is wrong. */ }
    }

    private companion object {
        val thread = Executors.newSingleThreadExecutor()
    }
}
