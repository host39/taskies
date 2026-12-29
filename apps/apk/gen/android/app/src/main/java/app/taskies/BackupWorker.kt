package app.taskies

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/** The Rust side of scheduled backups (apps/apk/src/background.rs). */
object BackupNative {
  @JvmStatic external fun run(dataDir: String, now: Long): String
}

/**
 * Scheduled app backups while the app is closed (docs/backup.md, "App Backups"): WorkManager runs
 * this about every hour, when the battery and storage are not low, and the Rust side writes the
 * backup when the schedule the app saved says it is due. Android decides the exact time, so a
 * backup may come later than its slot, never earlier.
 */
class BackupWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  override fun doWork(): Result {
    // The open app runs its own schedule; running here too would write the backup twice.
    if (foreground) return Result.success()
    return try {
      System.loadLibrary("taskies_apk")
      SyncNative.keys(applicationContext)
      val outcome = BackupNative.run(applicationContext.dataDir.absolutePath, System.currentTimeMillis())
      if (outcome.startsWith("failed")) Log.w(TAG, "native.backups.background.failed $outcome")
      // A failure is kept for the settings page and retried at the next slot, not right away.
      Result.success()
    } catch (error: Throwable) {
      Log.w(TAG, "native.backups.background.failed", error)
      Result.success()
    }
  }

  companion object {
    private const val TAG = "Taskies"
    private const val NAME = "taskies-backups"

    /** True while the app is on screen (MainActivity). */
    @Volatile var foreground = false

    /** Keeps the hourly check queued; a second call keeps the one already there. */
    fun schedule(context: Context) {
      val constraints = Constraints.Builder()
        .setRequiresBatteryNotLow(true)
        .setRequiresStorageNotLow(true)
        .build()
      val request = PeriodicWorkRequestBuilder<BackupWorker>(1, TimeUnit.HOURS)
        .setConstraints(constraints)
        .build()
      WorkManager.getInstance(context)
        .enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, request)
    }
  }
}
