package app.taskies

import android.content.Context
import android.util.Log
import android.webkit.WebView
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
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
    try {
      val outcome = withContext(Dispatchers.Main) { alone.withLock { sync() } }
      Log.i(TAG, "native.sync.background.$outcome")
    } catch (error: Exception) {
      Log.w(TAG, "native.sync.background.failed", error)
    }
    // A failed account waits for the next run, as in the app.
    return Result.success()
  }

  private suspend fun sync(): String {
    // On screen the app syncs on its own schedule.
    if (BackupWorker.foreground) return "skipped"
    MainActivity.page?.let { return finish(it) }
    if (MainActivity.created || !SyncPage.supported()) return "skipped"
    val opened = withContext(Dispatchers.IO) {
      System.loadLibrary("taskies_apk")
      SyncNative.keys(applicationContext)
      SyncNative.open(applicationContext.dataDir.absolutePath)
    }
    if (opened != "ready") return opened
    // The app may have started meanwhile; then the store is its own.
    if (MainActivity.created) {
      SyncNative.close()
      return "skipped"
    }
    val page = SyncPage(applicationContext)
    try {
      return coroutineScope {
        val outcome = async { finish(page.view) }
        // A closed web view never answers.
        select {
          outcome.onAwait { it }
          page.ended.onAwait { "closed" }
        }.also { outcome.cancel() }
      }
    } finally {
      page.close()
      WidgetData.refresh(applicationContext)
    }
  }

  /** Asks the page to sync until it answers how that ended. */
  private suspend fun finish(view: WebView): String = withTimeoutOrNull(LIMIT) {
    var state = ask(view)
    while (state == "loading" || state == "running") {
      delay(POLL)
      state = ask(view)
    }
    state
  } ?: "timed-out"

  /** The page's `taskiesSync` (apps/web/src/background/sync.ts). */
  private suspend fun ask(view: WebView): String = suspendCancellableCoroutine { waiting ->
    view.evaluateJavascript("globalThis.taskiesSync?.() ?? 'loading'") { state ->
      if (waiting.isActive) waiting.resume(state.trim('"'))
    }
  }

  companion object {
    private const val TAG = "Taskies"
    private const val NAME = "taskies-sync"
    private const val AFTER_LEAVING = "taskies-sync-after-leaving"
    private const val POLL = 500L

    /**
     * Android can start both runs at once when the connection comes back, but only one page can
     * have the store.
     */
    private val alone = Mutex()

    /** Android stops a worker after ten minutes. */
    private const val LIMIT = 5 * 60_000L

    private fun online() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED)

    /** Keeps the regular sync queued; a second call keeps the one already there. */
    fun schedule(context: Context) {
      val request = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
        .setConstraints(online().setRequiresBatteryNotLow(true).build())
        .build()
      WorkManager.getInstance(context)
        .enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, request)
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
