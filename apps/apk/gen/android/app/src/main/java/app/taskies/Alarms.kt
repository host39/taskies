package app.taskies

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.icu.util.Calendar
import android.icu.util.GregorianCalendar
import android.icu.util.TimeZone as IcuTimeZone
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.app.NotificationCompat
import java.io.File
import java.util.TimeZone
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
  val snoozed: Boolean = false,
  val fired: Boolean = false,
  /** An unmigrated floating snooze supplied by the web view. */
  val legacySnooze: Boolean = false,
  private val zoneId: String? = null,
  /** Floating due date and optional time. Older alarms have no occurrence. */
  val occurrence: String? = null,
  /** Delivery was deferred while preserving this raw time. */
  val quietDeferred: Boolean = false,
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
    .put("snoozed", snoozed)
    .put("fired", fired)
    .put("zone", zoneId)
    .put("occurrence", occurrence)
    .put("quietDeferred", true.takeIf { quietDeferred })

  /** The same alarm at another time (a snooze). */
  fun snoozeAt(time: Long): Alarm =
    Alarm(id, taskId, title, body, time, mode, snoozed = true, occurrence = occurrence)

  fun markFired(): Alarm =
    Alarm(id, taskId, title, body, at, mode, snoozed, fired = true, zoneId = zoneId, occurrence = occurrence)

  fun withQuietDelay(value: Boolean): Alarm = if (quietDeferred == value) this else
    Alarm(id, taskId, title, body, at, mode, snoozed, fired, legacySnooze, zoneId, occurrence, value)

  /** Keep the scheduled local time if the device changed zones while Taskies was asleep. */
  fun inZone(zone: TimeZone): Alarm {
    if (snoozed || zoneId == zone.id) return this
    val time = if (zoneId == null) at else {
      val original = GregorianCalendar(IcuTimeZone.getTimeZone(zoneId)).apply { timeInMillis = at }
      alarmWallClock(IcuTimeZone.getTimeZone(zone.id)).apply {
        set(original.get(Calendar.YEAR), original.get(Calendar.MONTH), original.get(Calendar.DAY_OF_MONTH),
          original.get(Calendar.HOUR_OF_DAY), original.get(Calendar.MINUTE), original.get(Calendar.SECOND))
        set(Calendar.MILLISECOND, original.get(Calendar.MILLISECOND))
      }.timeInMillis
    }
    return Alarm(id, taskId, title, body, time, mode, fired = fired, zoneId = zone.id,
      occurrence = occurrence, quietDeferred = quietDeferred)
  }

  companion object {
    fun parse(item: JSONObject): Alarm = Alarm(
      id = item.getInt("id"),
      taskId = item.getString("taskId"),
      title = item.optString("title"),
      body = item.optString("body"),
      at = item.getLong("at"),
      mode = item.optString("mode", "once"),
      // Older versions recognized the snooze only through the notification text.
      snoozed = item.optBoolean("snoozed", item.optString("body") == "Snoozed reminder"),
      fired = item.optBoolean("fired"),
      legacySnooze = item.optBoolean("legacySnooze"),
      zoneId = item.optString("zone").takeIf { it.isNotEmpty() },
      occurrence = item.optString("occurrence").takeIf { it.isNotEmpty() },
      quietDeferred = item.optBoolean("quietDeferred"),
    )

    /** The alarms of a JSON array. */
    fun list(text: String): List<Alarm> {
      val items = if (text.trimStart().startsWith("{")) JSONObject(text).getJSONArray("alarms")
        else JSONArray(text)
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
  // Longer than the offset change between any two IANA time zones.
  private const val DELIVERY_HISTORY = 2L * 24L * 60L * 60_000L

  private const val SCHEDULED = "alarms.json"
  private const val QUEUE = "alarm-actions.json"
  private const val RESTORED_BOOT = "alarm-restored-boot"

  private val lock = Any()

  private data class Schedule(val rows: List<Alarm>, val quiet: ReminderQuietHours)

  /** Called when the person acts, so a running app takes the action at once. */
  @Volatile var listener: (() -> Unit)? = null

  // Scheduling

  /** Replaces the scheduled alarms with `alarms`. */
  fun replace(context: Context, alarms: List<Alarm>) {
    synchronized(lock) {
      val old = scheduled(context)
      install(context, old.rows, alarms, quiet = old.quiet)
    }
  }

  /** Replaces floating times without moving a native snooze or taking any pending action. */
  fun update(
    context: Context,
    alarms: List<Alarm>,
    taskIds: Set<String>,
    occurrences: String? = null,
    quietHours: JSONObject? = null,
    recentAlarms: List<Alarm> = emptyList(),
  ) = synchronized(lock) {
    val current = occurrences?.let { JSONObject(it) }
    // A changed zone moves a timer's epoch, but leaves its occurrence unchanged.
    // A legacy schedule or alarm cannot tell us whether the task advanced.
    fun matches(alarm: Alarm): Boolean =
      current == null || alarm.occurrence == null || current.optString(alarm.taskId) == alarm.occurrence
    val now = System.currentTimeMillis()
    val zone = TimeZone.getDefault()
    val (persisted, previousQuiet) = scheduled(context, zone)
    val pending = reminderActions(queued(context))
    val quiet = ReminderQuietHours(quietHours, zone)
    // Reject invalid settings before altering the current schedule.
    quiet.delay(now)
    val boot = bootCount(context)
    val previous = read(context, RESTORED_BOOT)?.toIntOrNull()
    val recent = recentAlarms.filter(::matches).associateBy { it.id }
    val deferred = mutableSetOf<Int>()
    val old = inCurrentZone(persisted.filter(::matches), pending, zone).map { alarm ->
      val wasQuiet = alarm.quietDeferred || previousQuiet.delay(alarm.at) > alarm.at || quiet.delay(now) > now
      if (alarm.fired || alarm.at > now || !wasQuiet || alarm.taskId !in taskIds) return@map alarm
      if (alarm.snoozed) {
        deferred += alarm.id
        return@map alarm
      }
      val valid = recent[alarm.id]?.inZone(zone)?.takeIf {
        it.taskId == alarm.taskId && it.occurrence == alarm.occurrence && it.at == alarm.at
      }
      if (valid != null) deferred += alarm.id
      valid ?: alarm
    }
    val recovering = needsRecovery(context, boot, previous, now)
    val kept = old.filter { it.taskId in taskIds && it.at > now - DELIVERY_HISTORY && it.fired }
    val retries = old.asSequence()
      .filter { it.taskId in taskIds && quiet.wakeTime(it.at, now) > now && !it.fired }
      .filter { alarm ->
        val action = pending[alarm.taskId]
        !alarm.hasPendingComplete(action) && (alarm.snoozed || alarm.isLegacySnooze(action))
      }
      .map { if (it.snoozed) it else it.snoozeAt(it.at) }
      .groupBy { it.taskId }
      .mapValues { (_, entries) -> entries.maxBy { it.at } }
      .toMutableMap()
    val firedIds = kept.mapTo(mutableSetOf()) { it.id }
    val recentSnoozes = old.asSequence()
      .filter { it.snoozed && it.at <= now && it.at > now - DELIVERY_HISTORY }
      .groupBy { it.taskId }
      .mapValues { (_, entries) -> entries.maxOf { it.at } }
    for (alarm in alarms.filter { it.snoozed && matches(it) }.sortedByDescending { it.at }) {
      val previous = recentSnoozes[alarm.taskId]
      if (alarm.taskId !in taskIds || quiet.wakeTime(alarm.at, now) <= now || alarm.id in firedIds ||
        (previous != null && (alarm.legacySnooze || alarm.at - SNOOZE_MINUTES * 60_000L <= previous)) ||
        alarm.hasPendingComplete(pending[alarm.taskId])
      ) continue
      retries.putIfAbsent(alarm.taskId, alarm.snoozeAt(alarm.at))
    }
    // Startup work can precede the boot broadcast. At other times, claim only
    // already scheduled alarms matched by a fresh read of the task's reminders.
    val checked = if (recovering || deferred.isNotEmpty()) {
      catchUp(context, old, pending, retries.keys, now, quiet, taskIds) {
        it.id in deferred || (recovering && !it.quietDeferred)
      }
    } else old
    val claimed = checked.filter {
      it.taskId in taskIds && it.fired && (it.at > now - DELIVERY_HISTORY || (recovering && it.snoozed))
    }
    val waiting = checked.filter { alarm ->
      val wake = quiet.wakeTime(alarm.at, now)
      val retry = retries[alarm.taskId]?.let { quiet.wakeTime(it.at, now) } ?: now
      alarm.id in deferred && !alarm.fired && !alarm.snoozed && wake > retry &&
        !alarm.hasPendingComplete(pending[alarm.taskId])
    }
    val known = (claimed + waiting + retries.values).mapTo(mutableSetOf()) { it.id }
    val next = alarms.map { it.inZone(zone) }.filter { alarm ->
      val wake = quiet.wakeTime(alarm.at, now)
      val retry = retries[alarm.taskId]?.let { quiet.wakeTime(it.at, now) } ?: now
      !alarm.snoozed && matches(alarm) && !alarm.hasPendingComplete(pending[alarm.taskId]) &&
        alarm.id !in known && wake > retry
    }
    install(context, persisted, claimed + retries.values + waiting + next, now, quiet = quiet)
    rememberBoot(context, boot)
  }

  private fun install(
    context: Context,
    old: List<Alarm>,
    next: List<Alarm>,
    after: Long = System.currentTimeMillis(),
    keepDueTimers: Boolean = false,
    quiet: ReminderQuietHours,
  ) {
    // A permission refresh must not remove a due timer Android is about to deliver.
    val due = if (keepDueTimers) next.filter { !it.fired && quiet.wakeTime(it.at, after) <= after }
      .associateBy { it.id } else emptyMap()
    // Cancel only the delivery timer. A notification already ringing owns its quiet timer.
    val manager = context.getSystemService(AlarmManager::class.java)
    for (alarm in old) {
      if (!alarm.fired && due[alarm.id]?.at != alarm.at) manager.cancel(broadcast(context, FIRE, alarm))
    }
    save(context, next.map { alarm ->
      alarm.withQuietDelay(!alarm.fired && quiet.wakeTime(alarm.at, after) > alarm.at)
    }, quiet)
    for (alarm in next) {
      val wake = quiet.wakeTime(alarm.at, after)
      if (!alarm.fired && wake > after) schedule(context, alarm, wake)
    }
  }

  private fun reminderActions(actions: JSONArray): Map<String, JSONObject> = buildMap {
    for (index in 0 until actions.length()) {
      val action = actions.optJSONObject(index) ?: continue
      if (action.optString("action") in setOf("complete", "snooze")) {
        put(action.optString("taskId"), action)
      }
    }
  }

  private fun Alarm.hasPendingComplete(action: JSONObject?): Boolean =
    action?.optString("action") == "complete" &&
      action.optString("occurrence").ifEmpty { null } == occurrence

  // #343 already persisted the exact retry, without an explicit snooze marker.
  private fun Alarm.isLegacySnooze(action: JSONObject?): Boolean =
    occurrence == null && action != null && !action.has("occurrence") &&
      action.optString("action") == "snooze" && at == action.optLong("at") + SNOOZE_MINUTES * 60_000L

  private fun inCurrentZone(
    alarms: List<Alarm>,
    actions: Map<String, JSONObject>,
    zone: TimeZone,
  ): List<Alarm> = alarms.map {
    if (!it.snoozed && !it.fired && it.isLegacySnooze(actions[it.taskId])) it.snoozeAt(it.at)
    else it.inZone(zone)
  }

  private fun bootCount(context: Context): Int? =
    Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1).takeIf { it >= 0 }

  private fun rememberBoot(context: Context, boot: Int?) {
    if (boot != null && read(context, RESTORED_BOOT) != boot.toString()) {
      write(context, RESTORED_BOOT, boot.toString())
    }
  }

  private fun needsRecovery(context: Context, boot: Int?, previous: Int?, now: Long): Boolean {
    if (boot != null && previous != null) return boot != previous
    // Schedules from before boot tracking can still predate this boot. Do not use
    // wall time once a boot count is available, because the clock can be changed.
    val savedAt = File(context.filesDir, SCHEDULED).lastModified()
    return savedAt != 0L && savedAt < now - SystemClock.elapsedRealtime()
  }

  /** Restores timers and, after a reboot, catches up on alarms missed while powered off. */
  fun restore(context: Context, afterBoot: Boolean = false): Unit = synchronized(lock) {
    // Android can grant exact alarm access before the first schedule exists.
    if (!File(context.filesDir, SCHEDULED).exists()) return@synchronized
    val now = System.currentTimeMillis()
    val zone = TimeZone.getDefault()
    val (old, quiet) = scheduled(context, zone)
    val pending = reminderActions(queued(context))
    val alarms = inCurrentZone(old, pending, zone)
    val boot = bootCount(context)
    val previous = read(context, RESTORED_BOOT)?.toIntOrNull()
    val recovering = needsRecovery(context, boot, previous, now)
    val futureSnoozes = alarms.filter { it.snoozed && !it.fired && quiet.wakeTime(it.at, now) > now }
      .groupBy { it.taskId }.mapValues { (_, entries) -> entries.maxBy { it.at } }
    val claimed = if (afterBoot && (boot == null || boot != previous)) {
      catchUp(context, alarms, pending, futureSnoozes.keys, now, quiet)
    } else alarms
    val next = claimed.filter { alarm ->
      if (alarm.hasPendingComplete(pending[alarm.taskId])) return@filter alarm.fired
      val snooze = futureSnoozes[alarm.taskId]
      alarm.fired || snooze == null || alarm === snooze || (!alarm.snoozed &&
        quiet.wakeTime(alarm.at, now) > quiet.wakeTime(snooze.at, now))
    }
    install(context, old, next, now, keepDueTimers = !afterBoot, quiet = quiet)
    // A permission or package broadcast can precede BOOT_COMPLETED. Leave the
    // previous boot marker in place until the missed alarms are actually claimed.
    if (afterBoot || !recovering) rememberBoot(context, boot)
    else if (previous == null && boot != null) rememberBoot(context, boot - 1)
  }

  private fun catchUp(
    context: Context,
    alarms: List<Alarm>,
    pending: Map<String, JSONObject>,
    snoozedUntilLater: Set<String>,
    now: Long,
    quiet: ReminderQuietHours,
    activeTasks: Set<String>? = null,
    claim: (Alarm) -> Boolean = { true },
  ): List<Alarm> {
    val delivered = alarms.filter { it.fired }.groupBy { it.taskId }
      .mapValues { (_, entries) -> entries.maxOf { it.at } }
    val missed = alarms.filter {
      !it.fired && claim(it) && quiet.wakeTime(it.at, now) <= now &&
        (activeTasks == null || it.taskId in activeTasks) &&
        !it.hasPendingComplete(pending[it.taskId])
    }.groupBy { it.taskId }
    var result = alarms
    for ((taskId, entries) in missed) {
      // Snooze wins when the end of quiet hours makes several reminders due together.
      val latest = entries.maxWith(compareBy<Alarm> { quiet.delay(it.at) }
        .thenBy { quiet.enabled && it.snoozed }.thenBy { it.at })
      result = result.map { if (it in entries) it.markFired() else it }
      // Claim one task at a time before posting. A restart can still recover
      // the other tasks if the process stops while posting this notification.
      save(context, result, quiet)
      if (taskId !in snoozedUntilLater && latest.at > (delivered[taskId] ?: Long.MIN_VALUE)) {
        deliver(context, latest)
      }
    }
    return result
  }

  private fun save(context: Context, alarms: List<Alarm>, quiet: ReminderQuietHours) {
    val rows = JSONArray(alarms.map { it.json() })
    val envelope = quiet.settings?.let { JSONObject().put("alarms", rows).put("quietHours", it) }
    write(context, SCHEDULED, (envelope ?: rows).toString())
  }

  private fun scheduled(context: Context, zone: TimeZone = TimeZone.getDefault()): Schedule {
    val text = read(context, SCHEDULED) ?: return Schedule(emptyList(), ReminderQuietHours(zone = zone))
    return try {
      val quietHours = if (text.trimStart().startsWith("{")) JSONObject(text).optJSONObject("quietHours")
        else null
      Schedule(Alarm.list(text), ReminderQuietHours(quietHours, zone))
    } catch (error: Exception) {
      Schedule(emptyList(), ReminderQuietHours(zone = zone))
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

  private fun schedule(context: Context, alarm: Alarm, wake: Long) {
    val manager = context.getSystemService(AlarmManager::class.java)
    val fire = broadcast(context, FIRE, alarm)
    try {
      when {
        !exact(context) -> manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, wake, fire)
        // An alarm clock shows in the status bar and wakes the phone from Doze to the minute.
        alarm.loud -> manager.setAlarmClock(
          AlarmManager.AlarmClockInfo(wake, open(context, alarm)),
          fire,
        )
        else -> manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, wake, fire)
      }
    } catch (error: SecurityException) {
      manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, wake, fire)
    }
  }

  private fun cancel(context: Context, alarm: Alarm) {
    val manager = context.getSystemService(AlarmManager::class.java)
    manager.cancel(broadcast(context, FIRE, alarm))
    manager.cancel(broadcast(context, QUIET, alarm))
  }

  // Ringing

  /** Rings `alarm` now. */
  fun ring(context: Context, alarm: Alarm): Unit = synchronized(lock) {
    val zone = TimeZone.getDefault()
    val (all, quiet) = scheduled(context, zone)
    val stored = all.find {
      it.id == alarm.id && it.taskId == alarm.taskId && it.at == alarm.at && !it.fired
    } ?: return@synchronized
    val pending = reminderActions(queued(context))
    if (stored.hasPendingComplete(pending[stored.taskId])) return@synchronized
    val now = System.currentTimeMillis()
    val current = inCurrentZone(listOf(stored), pending, zone).single()
    val adjusted = all.map { if (it === stored) current else it }
    val wake = quiet.wakeTime(current.at, now)
    if (wake > now) {
      val postponed = current.withQuietDelay(wake > current.at)
      if (postponed !== stored) save(context, adjusted.map { if (it === current) postponed else it }, quiet)
      schedule(context, postponed, wake)
      return@synchronized
    }
    if (quiet.enabled) {
      val futureSnooze = adjusted.any {
        !it.fired && it.taskId == current.taskId && quiet.wakeTime(it.at, now) > now &&
          (it.snoozed || it.isLegacySnooze(pending[it.taskId]))
      }
      catchUp(context, adjusted, pending, if (futureSnooze) setOf(current.taskId) else emptySet(),
        now, quiet, setOf(current.taskId)) {
        // A zone change cannot claim a different alarm's stale broadcast.
        it.inZone(zone).at == it.at
      }
      return@synchronized
    }
    val newer = all.any { it.taskId == current.taskId && it.fired && it.inZone(zone).at >= current.at }
    val futureSnooze = all.any {
      !it.fired && it.taskId == current.taskId && it.at > now &&
        (it.snoozed || it.isLegacySnooze(pending[it.taskId]))
    }
    save(context, adjusted.map { if (it === current) it.markFired() else it }, quiet)
    if (!newer && !futureSnooze) deliver(context, current)
  }

  private fun deliver(context: Context, alarm: Alarm) {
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
    synchronized(lock) {
      val tracksOccurrence = action == "complete" || action == "snooze"
      val persisted = if (action == "snooze" || (tracksOccurrence && alarm.occurrence != null))
        scheduled(context) else null
      val previous = persisted?.rows.orEmpty()
      // An old action may still arrive after a sync replaces its occurrence.
      val stale = tracksOccurrence && alarm.occurrence != null &&
        previous.none { it.taskId == alarm.taskId && it.occurrence == alarm.occurrence }
      if (!stale || previous.none { it.id == alarm.id }) {
        context.getSystemService(NotificationManager::class.java).cancel(alarm.id)
        context.getSystemService(AlarmManager::class.java).cancel(broadcast(context, QUIET, alarm))
        AlarmActivity.close(alarm.id)
      }
      if (stale) return
      val queue = queued(context)
      val item = JSONObject().put("taskId", alarm.taskId).put("action", action).put("at", now)
      if (tracksOccurrence) item.put("occurrence", alarm.occurrence)
      queue.put(item)
      write(context, QUEUE, queue.toString())
      if (action == "snooze" && persisted != null) {
        // A restart forgets the system timer before the app can process the queued action.
        val retry = alarm.snoozeAt(now + SNOOZE_MINUTES * 60_000L)
        val quiet = persisted.quiet
        val wake = quiet.wakeTime(retry.at, now)
        val superseded = previous.filter {
          it.taskId == alarm.taskId && (it.id == alarm.id || it.snoozed ||
            (!it.fired && quiet.wakeTime(it.at, now) <= wake))
        }
        for (old in superseded) if (!old.fired) cancel(context, old)
        save(context, previous - superseded.toSet() + retry.withQuietDelay(wake > retry.at), quiet)
        schedule(context, retry, wake)
      }
    }
    listener?.invoke()
  }

  /** The actions the web app has not taken yet, oldest first; empties the queue. */
  fun take(context: Context): JSONArray = synchronized(lock) {
    val queue = queued(context)
    val actions = reminderActions(queue)
    if (actions.isNotEmpty()) {
      // Mark an older persisted retry before the action that identifies it leaves this queue.
      val (old, quiet) = scheduled(context)
      val marked = old.map {
        if (!it.snoozed && !it.fired && it.isLegacySnooze(actions[it.taskId])) it.snoozeAt(it.at) else it
      }
      if (marked != old) save(context, marked, quiet)
    }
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
