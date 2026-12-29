package app.taskies

import android.content.Context
import android.os.Build
import android.util.Log
import android.webkit.WebView
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.Operation
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Syncs accounts and linked apps while the app is not on screen (docs/sync.md, "Android
 * Background Sync"): about every half hour with a connection, and once after the person leaves
 * the app, so a change made offline goes out when the connection is back. Android decides the
 * exact time. An app still in memory syncs in its own page; otherwise SyncPage loads one.
 */
class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val remindersOnly = inputData.getBoolean(REMINDERS_ONLY, false)
    try {
      val outcome = withContext(Dispatchers.Main) { alone.withLock { sync(remindersOnly) } }
      Log.i(TAG, "native.sync.background.$outcome")
      if (remindersOnly && (outcome == "closed" || outcome == "failed" || outcome == "timed-out")) {
        return Result.retry()
      }
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      Log.w(TAG, "native.sync.background.failed", error)
      if (remindersOnly) return Result.retry()
    }
    // A failed account waits for the next run, as in the app.
    return Result.success()
  }

  private suspend fun sync(remindersOnly: Boolean): String {
    // On screen the app syncs on its own schedule.
    if (!remindersOnly && BackupWorker.foreground) return "skipped"
    MainActivity.page?.let { return finish(it, remindersOnly) }
    if ((!remindersOnly && MainActivity.created) || !SyncPage.supported()) return "skipped"
    var ownsStore = false
    var activePage: SyncPage? = null
    try {
      val opened = withContext(Dispatchers.IO) {
        System.loadLibrary("taskies_apk")
        if (!remindersOnly) SyncNative.keys(applicationContext)
        SyncNative.open(applicationContext.dataDir.absolutePath, remindersOnly).also {
          ownsStore = it == "ready"
        }
      }
      if (opened != "ready") {
        return if (remindersOnly && opened.startsWith("failed")) "failed" else opened
      }
      // The app may have started while the worker was opening the store.
      if (MainActivity.page != null || (!remindersOnly && MainActivity.created)) {
        return if (remindersOnly) "closed" else "skipped"
      }
      val page = SyncPage(applicationContext, remindersOnly)
      activePage = page
      return coroutineScope {
        val outcome = async { finish(page.view, remindersOnly) }
        // A closed web view never answers.
        select {
          outcome.onAwait { it }
          page.ended.onAwait { "closed" }
        }.also { outcome.cancel() }
      }
    } finally {
      if (activePage == null) {
        if (ownsStore) SyncNative.close()
      } else {
        activePage.close()
        if (!remindersOnly) WidgetData.refresh(applicationContext)
      }
    }
  }

  /** Asks the page to sync until it answers how that ended. */
  private suspend fun finish(view: WebView, remindersOnly: Boolean): String = withTimeoutOrNull(
    if (remindersOnly) REMINDER_LIMIT else LIMIT,
  ) {
    var state = ask(view, remindersOnly)
    while (state == "loading" || state == "running") {
      delay(POLL)
      state = ask(view, remindersOnly)
    }
    state
  } ?: "timed-out"

  /** The page's `taskiesSync` (apps/web/src/background/sync.ts). */
  private suspend fun ask(view: WebView, remindersOnly: Boolean): String = suspendCancellableCoroutine { waiting ->
    view.evaluateJavascript("globalThis.taskiesSync?.($remindersOnly) ?? 'loading'") { state ->
      if (waiting.isActive) waiting.resume(state.trim('"'))
    }
  }

  companion object {
    private const val TAG = "Taskies"
    private const val NAME = "taskies-sync"
    private const val AFTER_LEAVING = "taskies-sync-after-leaving"
    private const val CLOCK_REFRESH = "taskies-reminder-timezone"
    private const val REMINDER_REFRESH = "taskies-reminder-refresh"
    private const val DAILY_SUMMARY = "taskies-daily-summary"
    private const val REMINDERS_ONLY = "reminders-only"
    private const val POLL = 500L

    /**
     * Android can start both runs at once when the connection comes back, but only one page can
     * have the store.
     */
    private val alone = Mutex()

    /** Android stops a worker after ten minutes. */
    private const val LIMIT = 5 * 60_000L
    private const val REMINDER_LIMIT = 30_000L

    private fun online() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED)

    /** Refreshes the coming week after a clock or time-zone change, also offline. */
    fun clockChanged(context: Context): Operation {
      val request = OneTimeWorkRequestBuilder<SyncWorker>()
        .setInputData(workDataOf(REMINDERS_ONLY to true))
        .build()
      return WorkManager.getInstance(context)
        .enqueueUniqueWork(CLOCK_REFRESH, ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }

    /** Refreshes the tasks behind a due summary without waiting for account sync. */
    fun refreshSummary(context: Context): Operation {
      val request = OneTimeWorkRequestBuilder<SyncWorker>()
        .setInputData(workDataOf(REMINDERS_ONLY to true))
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        request.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
      }
      return WorkManager.getInstance(context)
        .enqueueUniqueWork(DAILY_SUMMARY, ExistingWorkPolicy.KEEP, request.build())
    }

    /** Keeps account sync and the local reminder schedule queued independently. */
    fun schedule(context: Context) {
      val scheduler = WorkManager.getInstance(context)
      val sync = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
        .setConstraints(online().setRequiresBatteryNotLow(true).build())
        .build()
      scheduler.enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, sync)

      // Refresh daily to keep the seven-day alarm window ahead of the device.
      val reminders = PeriodicWorkRequestBuilder<SyncWorker>(1, TimeUnit.DAYS)
        .setInputData(workDataOf(REMINDERS_ONLY to true))
        .build()
      scheduler.enqueueUniquePeriodicWork(REMINDER_REFRESH, ExistingPeriodicWorkPolicy.KEEP, reminders)
    }

    /** The person left the app: sync once more, when there is a connection. */
    fun afterLeaving(context: Context) {
      val request = OneTimeWorkRequestBuilder<SyncWorker>()
        .setConstraints(online().build())
        .setInitialDelay(15, TimeUnit.SECONDS)
        .build()
      WorkManager.getInstance(context)
        .enqueueUniqueWork(AFTER_LEAVING, ExistingWorkPolicy.REPLACE, request)
    }
  }
}
