package app.hirz.vault

import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.Executors

/** web/src/sync/background.js hands over the sign-in of the current account here, and takes it away again. */
@CapacitorPlugin(name = "HirzSync")
class HirzSyncPlugin : Plugin() {
    /** Only for an account that the server has just approved. */
    @PluginMethod fun keep(call: PluginCall) = answer(call) {
        val (project, uid, token) = listOf("project", "uid", "refreshToken").map { call.data.getString(it)!!.ifEmpty { null }!! }
        // A page built for the emulators of Firebase has accounts of another project.
        if (project == context.getString(R.string.project_id)) SyncSession.save(context, SyncAccount(uid, token))
    }

    /** It fails when the sign-in is still on this phone. */
    @PluginMethod fun forget(call: PluginCall) = answer(call) {
        SyncSession.forget(context, call.data.getString("uid")!!)
    }

    public override fun handleOnStart() { BackgroundSync.appVisible = true }

    /** The page may not get to upload its last changes any more. */
    override fun handleOnStop() {
        BackgroundSync.appVisible = false
        BackgroundSync.request(context)
    }

    private fun answer(call: PluginCall, work: () -> Unit) = thread.execute {
        try {
            work()
            call.resolve()
        } catch (error: Throwable) {
            call.reject("The sign-in for the background could not be changed", error.javaClass.simpleName)
        }
    }

    private companion object {
        val thread = Executors.newSingleThreadExecutor()
    }
}
