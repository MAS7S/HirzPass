package app.hirz.vault

import android.content.Context
import android.os.Build
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkRequest
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Lets Android run [CloudPush] when there is a network, also after a restart of the phone and while the app is closed.
 * WorkManager saves only the name of the work, never an account, a vault or a record.
 */
internal object BackgroundSync {
    const val NAME = "cloud-push"
    private val thread = Executors.newSingleThreadExecutor()

    /** The app is on the screen. Then its page uploads by itself, and must not find other rows at every look. */
    @Volatile var appVisible = false

    /** Call it after a change was saved. It comes back at once, and nothing that goes wrong here reaches the caller. */
    fun request(context: Context) {
        val app = context.applicationContext
        thread.execute { runCatching { schedule(app) } }
    }

    /** One run uploads everything that waits, so at most one more waits behind the one that is running. */
    internal fun schedule(context: Context) {
        val account = SyncSession.read(context)
        // The run looks again when the sign-in cannot be opened at this moment.
        if (account == null && !SyncSession.isSaved(context)) return
        if (account != null && VaultDatabase.of(context).waiting("${context.getString(R.string.project_id)}:${account.uid}").isEmpty()) return
        val manager = WorkManager.getInstance(context)
        val open = manager.getWorkInfosForUniqueWork(NAME).get().filterNot { it.state.isFinished }
        val policy = when {
            // After a failure it can wait for hours. A new change is a reason to try again now.
            open.any { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount > 0 } -> ExistingWorkPolicy.REPLACE
            // It has not started, so it will read this change as well.
            open.any { it.state != WorkInfo.State.RUNNING } -> return
            else -> ExistingWorkPolicy.APPEND_OR_REPLACE
        }
        manager.enqueueUniqueWork(NAME, policy, work()).result.get()
    }

    internal fun work() = OneTimeWorkRequest.Builder(SyncWorker::class.java)
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, WorkRequest.DEFAULT_BACKOFF_DELAY_MILLIS, TimeUnit.MILLISECONDS)
        // Older versions of Android would show a notification for it. There it is ordinary work.
        .apply { if (Build.VERSION.SDK_INT >= 31) setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST) }
        .build()
}

internal class SyncWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result = answer(runAttemptCount) { CloudPush(applicationContext).run { isStopped || BackgroundSync.appVisible } }

    companion object {
        private const val PROBLEMS = 10 // About nine hours. Tries without an answer of the server count too.

        /** A failure would also end the run that waits behind this one, so the answer is never "failed". */
        internal fun answer(attempt: Int, push: () -> PushResult): Result = try {
            if (push() == PushResult.RETRY) Result.retry() else Result.success()
        } catch (_: Exception) {
            // For example a storage that cannot be read now. The app shows that. It is no reason to try forever.
            if (attempt < PROBLEMS) Result.retry() else Result.success()
        }
    }
}
