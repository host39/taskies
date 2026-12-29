package app.taskies

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/** Rings scheduled reminders and takes the buttons on them (Alarms.kt, docs/reminders.md). */
class AlarmReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Alarms.INTERVAL_WAKE) {
      Alarms.ringIntervals(context)
      return
    }
    if (intent.action == DailySummaries.WAKE) {
      if (DailySummaries.wake(context)) refreshReminders(context, summary = true)
      return
    }
    val alarm = Alarm.parse(intent.getStringExtra(Alarms.EXTRA_ALARM)) ?: return
    when (intent.action) {
      Alarms.FIRE -> Alarms.ring(context, alarm)
      Alarms.QUIET -> Alarms.quiet(context, alarm)
      Alarms.COMPLETE -> Alarms.act(context, alarm, "complete")
      Alarms.SNOOZE -> Alarms.act(context, alarm, "snooze")
      Alarms.DISMISS -> Alarms.act(context, alarm, "dismiss")
    }
  }
}

/** The system forgets scheduled alarms on a restart or an update: schedule them again. */
class AlarmRestoreReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (intent.action) {
      Intent.ACTION_BOOT_COMPLETED -> {
        Alarms.restore(context, afterBoot = true)
        DailySummaries.restore(context)
      }
      Intent.ACTION_MY_PACKAGE_REPLACED,
      "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED",
      -> {
        Alarms.restore(context)
        DailySummaries.restore(context)
      }
      Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED -> {
        Alarms.rearmIntervals(context)
        refreshReminders(context)
      }
    }
  }
}

private fun BroadcastReceiver.refreshReminders(context: Context, summary: Boolean = false) {
  val broadcast = goAsync()
  try {
    val operation = if (summary) SyncWorker.refreshSummary(context) else SyncWorker.clockChanged(context)
    operation.result.addListener(
      { broadcast.finish() },
      ContextCompat.getMainExecutor(context),
    )
  } catch (error: RuntimeException) {
    broadcast.finish()
    throw error
  }
}
