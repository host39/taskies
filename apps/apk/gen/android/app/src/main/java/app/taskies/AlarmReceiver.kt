package app.taskies

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/** Rings scheduled reminders and takes the buttons on them (Alarms.kt, docs/reminders.md). */
class AlarmReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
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
      Intent.ACTION_BOOT_COMPLETED -> Alarms.restore(context, afterBoot = true)
      Intent.ACTION_MY_PACKAGE_REPLACED,
      "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED",
      -> Alarms.restore(context)
      Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED -> {
        val broadcast = goAsync()
        try {
          SyncWorker.clockChanged(context).result.addListener(
            { broadcast.finish() },
            ContextCompat.getMainExecutor(context),
          )
        } catch (error: RuntimeException) {
          broadcast.finish()
          throw error
        }
      }
    }
  }
}
