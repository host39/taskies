package app.taskies

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.AtomicFile
import androidx.core.app.NotificationCompat
import java.io.File
import java.io.FileNotFoundException
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** Rechecks the local workspace at the delivery time. Task text lives only in the fresh payload. */
internal object DailySummaries {
  const val WAKE = "app.taskies.summary.WAKE"
  private const val CHANNEL = "daily-summary"
  private const val NOTIFICATION_ID = 1
  private val retryMillis = TimeUnit.MINUTES.toMillis(15)
  private val lock = Any()

  private data class Input(val time: LocalTime, val bodies: Map<LocalDate, String>) {
    companion object {
      fun parse(json: String): Input = try {
        val payload = JSONObject(json)
        val time = LocalTime.parse(payload.getString("time"))
        val days = payload.getJSONArray("days")
        val bodies = (0 until days.length()).associate { index ->
          val day = days.getJSONObject(index)
          val date = LocalDate.parse(day.getString("day"))
          require(LocalDateTime.parse(day.getString("localAt")) == date.atTime(time))
          date to day.getString("body")
        }
        Input(time, bodies)
      } catch (error: Exception) {
        throw IllegalArgumentException("The daily summary schedule is invalid.")
      }
    }
  }

  private data class Saved(
    val time: LocalTime? = null,
    val quietHours: String? = null,
    val pendingDay: LocalDate? = null,
    val lastDelivered: LocalDate? = null,
  )

  private data class Wake(val day: LocalDate, val at: Long)

  /** Accept fresh task data from the same foreground or offline worker route as reminders. */
  fun update(context: Context, json: String?, quietHours: JSONObject?) = synchronized(lock) {
    val input = json?.let(Input::parse)
    val existing = load(context)
    if (input == null) {
      if (existing?.time != null) {
        save(context, Saved(lastDelivered = existing.lastDelivered))
        val wake = intent(context)
        context.getSystemService(AlarmManager::class.java).cancel(wake)
        wake.cancel()
        context.getSystemService(NotificationManager::class.java).cancel(CHANNEL, NOTIFICATION_ID)
      }
      return@synchronized
    }

    val now = System.currentTimeMillis()
    val quiet = ReminderQuietHours(quietHours)
    val next = Saved(input.time, quietHours?.toString(),
      existing?.pendingDay?.takeIf { existing.time == input.time }, existing?.lastDelivered)
    val wake = plan(next, input.time, quiet, now, catchUp = true)
    val body = input.bodies[wake.day]?.takeIf { wake.at <= now }
    if (body == null) {
      val waiting = next.copy(pendingDay = wake.day)
      if (existing != waiting) save(context, waiting)
      arm(context, if (wake.at <= now) now + retryMillis else wake.at)
      return@synchronized
    }

    val notifications = context.getSystemService(NotificationManager::class.java)
    val posted = body.isNotBlank() && allowed(notifications) && post(context, notifications, body)
    val delivered = if (posted) maxOf(wake.day, quiet.localDate(System.currentTimeMillis())) else next.lastDelivered
    val settled = next.copy(pendingDay = null, lastDelivered = delivered)
    val future = plan(settled, input.time, quiet, now)
    save(context, settled.copy(pendingDay = future.day))
    arm(context, future.at)
  }

  /** Restores the timer after boot, package update, or exact-alarm permission changes. */
  fun restore(context: Context) {
    refreshTimer(context, waking = false)
  }

  /** A due timer asks the receiver to reload the workspace. An old or early timer does not. */
  fun wake(context: Context): Boolean = refreshTimer(context, waking = true)

  private fun refreshTimer(context: Context, waking: Boolean): Boolean = synchronized(lock) {
    val existing = load(context) ?: return@synchronized false
    val time = existing.time ?: return@synchronized false
    val now = System.currentTimeMillis()
    val quiet = ReminderQuietHours(existing.quietHours?.let(::JSONObject))
    val missedDay = existing.pendingDay?.isBefore(quiet.localDate(now)) == true
    val wake = plan(existing, time, quiet, now, catchUp = !waking || missedDay)
    val due = waking && wake.at <= now
    if (existing.pendingDay != wake.day) save(context, existing.copy(pendingDay = wake.day))
    // If the offline worker cannot load the current workspace, retry within the same local day.
    arm(context, if (due) now + retryMillis else maxOf(wake.at, now))
    due
  }

  private fun plan(
    saved: Saved, time: LocalTime, quiet: ReminderQuietHours, now: Long, catchUp: Boolean = false,
  ): Wake {
    val today = quiet.localDate(now)
    val earliest = maxOf(today, saved.lastDelivered?.plusDays(1) ?: today)
    fun nominal(day: LocalDate): Long = quiet.epoch(day.atTime(time))
    if (catchUp && earliest == today) {
      // Only a summary whose quiet-adjusted deadline belongs to today can be caught up.
      val latest = listOf(today, today.minusDays(1)).firstOrNull { day ->
        val deadline = quiet.delay(nominal(day))
        deadline <= now && quiet.localDate(deadline) == today
      }
      if (latest != null) return Wake(latest, quiet.wakeTime(nominal(latest), now))
    }
    // The watermark counts delivery dates. A slot on the preceding evening can
    // still deliver on the first eligible morning after overnight Quiet Hours.
    fun eligible(day: LocalDate) = quiet.localDate(quiet.delay(nominal(day))) >= earliest
    val first = earliest.minusDays(1).takeIf(::eligible) ?: earliest
    val upcoming = if (quiet.delay(nominal(first)) > now) first else first.plusDays(1)
    val pending = saved.pendingDay?.takeIf(::eligible)
    val day = if (pending == null) upcoming else minOf(pending, upcoming)
    return Wake(day, quiet.wakeTime(nominal(day), now))
  }

  private fun arm(context: Context, at: Long) {
    val alarms = context.getSystemService(AlarmManager::class.java)
    val wake = intent(context)
    if (Alarms.exact(context)) {
      try {
        alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, wake)
        return
      } catch (_: SecurityException) {
        // Exact alarm permission can be revoked while installing the timer.
      }
    }
    alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, wake)
  }

  private fun intent(context: Context): PendingIntent = PendingIntent.getBroadcast(
    context, 0, Intent(context, AlarmReceiver::class.java).setAction(WAKE), PendingIntent.FLAG_IMMUTABLE,
  )

  fun ensureChannel(notifications: NotificationManager): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      notifications.getNotificationChannel(CHANNEL) == null) {
      notifications.createNotificationChannel(
        NotificationChannel(CHANNEL, "Daily Summary", NotificationManager.IMPORTANCE_DEFAULT),
      )
    }
    return CHANNEL
  }

  private fun allowed(notifications: NotificationManager): Boolean {
    if (!notifications.areNotificationsEnabled()) return false
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
    val channel = notifications.getNotificationChannel(ensureChannel(notifications)) ?: return false
    return channel.importance != NotificationManager.IMPORTANCE_NONE
  }

  private fun post(context: Context, notifications: NotificationManager, body: String): Boolean {
    val open = PendingIntent.getActivity(context, NOTIFICATION_ID, WidgetData.open(context, "/today"),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val notification = NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(R.drawable.reminder_bell)
      .setContentTitle("Daily Summary")
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setContentIntent(open)
      .setOnlyAlertOnce(true)
      .setAutoCancel(true)
      .build()
    return try {
      notifications.notify(CHANNEL, NOTIFICATION_ID, notification)
      allowed(notifications)
    } catch (_: SecurityException) {
      // The next fresh schedule can still deliver if permission returns today.
      false
    }
  }

  private fun file(context: Context) = AtomicFile(File(context.filesDir, "daily-summary.json"))

  private fun load(context: Context): Saved? {
    val row = try {
      JSONObject(file(context).readFully().toString(Charsets.UTF_8))
    } catch (_: FileNotFoundException) {
      return null
    }
    fun text(key: String) = row.optString(key).takeIf { it.isNotEmpty() }
    return Saved(text("time")?.let(LocalTime::parse), row.optJSONObject("quietHours")?.toString(),
      text("pendingDay")?.let(LocalDate::parse), text("lastDelivered")?.let(LocalDate::parse))
  }

  private fun save(context: Context, saved: Saved) {
    val row = JSONObject().put("time", saved.time?.toString())
      .put("quietHours", saved.quietHours?.let(::JSONObject))
      .put("pendingDay", saved.pendingDay?.toString())
      .put("lastDelivered", saved.lastDelivered?.toString())
    val file = file(context)
    val stream = file.startWrite()
    try {
      stream.write(row.toString().toByteArray())
      file.finishWrite(stream)
    } catch (error: Exception) {
      file.failWrite(stream)
      throw error
    }
  }
}
