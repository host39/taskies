package app.taskies

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

// Reminders on Android (docs/reminders.md). The web app works out when tasks ring and hands the
// coming week over (AlarmPlugin.schedule); the system wakes AlarmReceiver at each time, also with
// the app closed and in Doze. "Ring until dismissed" and "Ring five times" ring like an alarm:
// an insistent sound on the Alarms channel and a lock screen alarm (AlarmActivity) until the
// person acts. What the person pressed waits in a queue (alarm-actions.json) for the web app,
// which completes or snoozes the task with its own task rules.

/** One ring, as the web app hands it over (`apps/web/src/reminders/mobile.ts`). */
class Alarm(
  val id: Int,
  val taskId: String,
  val title: String,
  val body: String,
  /** Epoch milliseconds. */
  val at: Long,
  /** `once`, `fiveTimes`, or `nonstop`. */
  val mode: String,
) {
  /** Rings like an alarm rather than as a single notification. */
  val loud: Boolean
    get() = mode != "once"

  fun json(): JSONObject = JSONObject()
    .put("id", id)
    .put("taskId", taskId)
    .put("title", title)
    .put("body", body)
    .put("at", at)
    .put("mode", mode)

  /** The same alarm at another time (a snooze). */
  fun at(time: Long): Alarm = Alarm(id, taskId, title, body, time, mode)

  companion object {
    fun parse(item: JSONObject): Alarm = Alarm(
      id = item.getInt("id"),
      taskId = item.getString("taskId"),
      title = item.optString("title"),
      body = item.optString("body"),
      at = item.getLong("at"),
      mode = item.optString("mode", "once"),
    )

    /** The alarms of a JSON array. */
    fun list(text: String): List<Alarm> {
      val items = JSONArray(text)
      return (0 until items.length()).map { parse(items.getJSONObject(it)) }
    }

    fun parse(text: String?): Alarm? = try {
      if (text == null) null else parse(JSONObject(text))
    } catch (error: Exception) {
      null
    }
  }
}

object Alarms {
  /** The channel of `once` reminders, shared with the notification plugin. */
  const val REMINDERS = "reminders"

  /** The channel of reminders that ring like an alarm. */
  const val ALARMS = "alarms"

  const val FIRE = "app.taskies.alarm.FIRE"
  const val QUIET = "app.taskies.alarm.QUIET"
  const val COMPLETE = "app.taskies.alarm.COMPLETE"
  const val SNOOZE = "app.taskies.alarm.SNOOZE"
  const val DISMISS = "app.taskies.alarm.DISMISS"

  /** The intent extra that carries an alarm as JSON. */
  const val EXTRA_ALARM = "app.taskies.alarm"

  /** The same snooze as the web app (`SNOOZE_MINUTES`). */
  const val SNOOZE_MINUTES = 15

  /** "Ring five times" rings this long, then stays in the shade without sound. */
  private const val FIVE_MINUTES = 5 * 60_000L

  private const val SCHEDULED = "alarms.json"
  private const val QUEUE = "alarm-actions.json"

  private val lock = Any()

  /** Called when the person acts, so a running app takes the action at once. */
  @Volatile var listener: (() -> Unit)? = null

  // Scheduling

  /** Replaces the scheduled alarms with `alarms`. */
  fun replace(context: Context, alarms: List<Alarm>) {
    synchronized(lock) {
      for (old in scheduled(context)) cancel(context, old)
      save(context, alarms)
      val now = System.currentTimeMillis()
      for (alarm in alarms) if (alarm.at > now) schedule(context, alarm)
    }
  }

  /** Schedules the saved alarms again (after a restart or an update of the app). */
  fun restore(context: Context) {
    synchronized(lock) {
      val now = System.currentTimeMillis()
      for (alarm in scheduled(context)) if (alarm.at > now) schedule(context, alarm)
    }
  }

  private fun save(context: Context, alarms: List<Alarm>) {
    write(context, SCHEDULED, JSONArray(alarms.map { it.json() }).toString())
  }

  private fun scheduled(context: Context): List<Alarm> {
    val text = read(context, SCHEDULED) ?: return emptyList()
    return try {
      Alarm.list(text)
    } catch (error: Exception) {
      emptyList()
    }
  }

  /** True when the system lets the app ring at the exact minute. */
  fun exact(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    return context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()
  }

  /** True when an alarm may take over the lock screen. */
  fun fullScreen(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < 34) return true
    return context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()
  }

  private fun schedule(context: Context, alarm: Alarm) {
    val manager = context.getSystemService(AlarmManager::class.java)
    val fire = broadcast(context, FIRE, alarm)
    try {
      when {
        !exact(context) -> manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.at, fire)
        // An alarm clock shows in the status bar and wakes the phone from Doze to the minute.
        alarm.loud -> manager.setAlarmClock(
          AlarmManager.AlarmClockInfo(alarm.at, open(context, alarm)),
          fire,
        )
        else -> manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.at, fire)
      }
    } catch (error: SecurityException) {
      manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.at, fire)
    }
  }

  private fun cancel(context: Context, alarm: Alarm) {
    val manager = context.getSystemService(AlarmManager::class.java)
    manager.cancel(broadcast(context, FIRE, alarm))
    manager.cancel(broadcast(context, QUIET, alarm))
  }

  // Ringing

  /** Rings `alarm` now. */
  fun ring(context: Context, alarm: Alarm) {
    channels(context)
    val builder = NotificationCompat.Builder(context, if (alarm.loud) ALARMS else REMINDERS)
      .setSmallIcon(R.drawable.reminder_bell)
      .setContentTitle(alarm.title)
      .setContentText(alarm.body)
      .setWhen(alarm.at)
      .setShowWhen(true)
      .setContentIntent(open(context, alarm))
      .setDeleteIntent(broadcast(context, DISMISS, alarm))
      .addAction(0, "Complete", broadcast(context, COMPLETE, alarm))
      .addAction(0, "Snooze $SNOOZE_MINUTES min", broadcast(context, SNOOZE, alarm))
    if (alarm.loud) {
      builder
        .setCategory(NotificationCompat.CATEGORY_ALARM)
        .setPriority(NotificationCompat.PRIORITY_MAX)
        .setOngoing(true)
        .setAutoCancel(false)
        .setFullScreenIntent(screen(context, alarm), true)
        .addAction(0, "Dismiss", broadcast(context, DISMISS, alarm))
        // Android 7 has no channels: the notification carries the alarm sound itself.
        .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), AudioManager.STREAM_ALARM)
        .setVibrate(longArrayOf(0, 800, 600, 800))
    } else {
      builder
        .setCategory(NotificationCompat.CATEGORY_REMINDER)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setAutoCancel(true)
    }
    val notification = builder.build()
    // Insistent: the sound and vibration repeat until the notification is handled.
    if (alarm.loud) notification.flags = notification.flags or Notification.FLAG_INSISTENT
    post(context, alarm.id, notification)
    if (alarm.mode == "fiveTimes") later(context, QUIET, alarm, System.currentTimeMillis() + FIVE_MINUTES)
  }

  /** "Ring five times" is over: the reminder stays in the shade, without sound. */
  fun quiet(context: Context, alarm: Alarm) {
    val manager = context.getSystemService(NotificationManager::class.java)
    if (manager.activeNotifications.none { it.id == alarm.id }) return
    channels(context)
    val notification = NotificationCompat.Builder(context, REMINDERS)
      .setSmallIcon(R.drawable.reminder_bell)
      .setContentTitle(alarm.title)
      .setContentText(alarm.body)
      .setWhen(alarm.at)
      .setShowWhen(true)
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(open(context, alarm))
      .setDeleteIntent(broadcast(context, DISMISS, alarm))
      .addAction(0, "Complete", broadcast(context, COMPLETE, alarm))
      .addAction(0, "Snooze $SNOOZE_MINUTES min", broadcast(context, SNOOZE, alarm))
      .build()
    post(context, alarm.id, notification)
    AlarmActivity.close(alarm.id)
  }

  /**
   * The person acted on a ringing alarm (`complete`, `snooze`, `dismiss`, or `open`): the sound
   * stops, and the action waits for the web app. A snooze also rings again in 15 minutes, so it
   * rings with the app closed.
   */
  fun act(context: Context, alarm: Alarm, action: String) {
    val now = System.currentTimeMillis()
    context.getSystemService(NotificationManager::class.java).cancel(alarm.id)
    context.getSystemService(AlarmManager::class.java).cancel(broadcast(context, QUIET, alarm))
    AlarmActivity.close(alarm.id)
    synchronized(lock) {
      val queue = queued(context)
      queue.put(JSONObject().put("taskId", alarm.taskId).put("action", action).put("at", now))
      write(context, QUEUE, queue.toString())
      if (action == "snooze") {
        // A restart forgets the system timer before the app can process the queued action.
        val retry = alarm.at(now + SNOOZE_MINUTES * 60_000L)
        save(context, scheduled(context).filterNot { it.id == alarm.id } + retry)
        schedule(context, retry)
      }
    }
    listener?.invoke()
  }

  /** The actions the web app has not taken yet, oldest first; empties the queue. */
  fun take(context: Context): JSONArray = synchronized(lock) {
    val queue = queued(context)
    File(context.filesDir, QUEUE).delete()
    queue
  }

  /** Queues taken actions again, before newer ones. */
  fun putBack(context: Context, actions: JSONArray) = synchronized(lock) {
    val newer = queued(context)
    for (index in 0 until newer.length()) actions.put(newer.get(index))
    write(context, QUEUE, actions.toString())
  }

  private fun queued(context: Context): JSONArray = try {
    JSONArray(read(context, QUEUE) ?: "[]")
  } catch (error: Exception) {
    JSONArray()
  }

  /** An intent from a ringing alarm opened the app: the alarm counts as handled. */
  fun opened(context: Context, intent: Intent?) {
    val alarm = Alarm.parse(intent?.getStringExtra(EXTRA_ALARM)) ?: return
    intent?.removeExtra(EXTRA_ALARM)
    act(context, alarm, "open")
  }

  // Android plumbing

  private fun channels(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java)
    if (manager.getNotificationChannel(REMINDERS) == null) {
      manager.createNotificationChannel(
        NotificationChannel(REMINDERS, "Reminders", NotificationManager.IMPORTANCE_HIGH).apply {
          description = "Task reminders"
          enableVibration(true)
        },
      )
    }
    if (manager.getNotificationChannel(ALARMS) == null) {
      // The alarm sound at the alarm volume; it rings in Do Not Disturb modes that let alarms through.
      val audio = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()
      manager.createNotificationChannel(
        NotificationChannel(ALARMS, "Alarms", NotificationManager.IMPORTANCE_HIGH).apply {
          description = "Reminders that ring until you act on them"
          setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), audio)
          enableVibration(true)
          vibrationPattern = longArrayOf(0, 800, 600, 800)
          setBypassDnd(true)
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        },
      )
    }
  }

  private fun post(context: Context, id: Int, notification: Notification) {
    try {
      context.getSystemService(NotificationManager::class.java).notify(id, notification)
    } catch (error: SecurityException) {
      // Notifications are not allowed; Settings, Reminders asks for them.
    }
  }

  private fun later(context: Context, action: String, alarm: Alarm, time: Long) {
    val manager = context.getSystemService(AlarmManager::class.java)
    val intent = broadcast(context, action, alarm)
    if (exact(context)) {
      manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, intent)
    } else {
      manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, intent)
    }
  }

  /** A broadcast to AlarmReceiver; the action and the alarm id tell intents apart. */
  private fun broadcast(context: Context, action: String, alarm: Alarm): PendingIntent {
    val intent = Intent(context, AlarmReceiver::class.java)
      .setAction(action)
      .putExtra(EXTRA_ALARM, alarm.json().toString())
    return PendingIntent.getBroadcast(
      context,
      alarm.id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  /** Opens the app at the task. */
  fun open(context: Context, alarm: Alarm): PendingIntent {
    val intent = WidgetData.open(context, "/today?task=${alarm.taskId}")
      .putExtra(EXTRA_ALARM, alarm.json().toString())
    return PendingIntent.getActivity(
      context,
      alarm.id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  /** The lock screen alarm. */
  private fun screen(context: Context, alarm: Alarm): PendingIntent {
    val intent = Intent(context, AlarmActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
      .putExtra(EXTRA_ALARM, alarm.json().toString())
    return PendingIntent.getActivity(
      context,
      alarm.id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun read(context: Context, name: String): String? {
    val file = File(context.filesDir, name)
    return if (file.exists()) file.readText() else null
  }

  private fun write(context: Context, name: String, text: String) {
    val target = File(context.filesDir, name)
    val temp = File(context.filesDir, "$name.tmp")
    temp.writeText(text)
    if (!temp.renameTo(target)) {
      target.writeText(text)
      temp.delete()
    }
  }
}
