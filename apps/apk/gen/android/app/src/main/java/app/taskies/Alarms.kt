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
import android.util.AtomicFile
import androidx.core.app.NotificationCompat
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.time.LocalDateTime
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
  val intervalTick: Boolean = false,
  /** Outbox receipt, persisted with the absolute deadline until the web app reads it. */
  val snoozePressedAt: Long? = null,
  /** A null occurrence is a known one-off retry when this flag is set. */
  val snoozeScopeKnown: Boolean = false,
) {
  /** Rings like an alarm rather than as a single notification. */
  val loud: Boolean
    get() = mode != "once"

  internal data class Notice(
    val id: Int, val at: Long, val taskId: String, val occurrence: String?, val intervalTick: Boolean,
  ) {
    fun matches(alarm: Alarm): Boolean =
      id == alarm.id && at == alarm.at && taskId == alarm.taskId && occurrence == alarm.occurrence
  }

  internal fun notice(): Notice = Notice(id, at, taskId, occurrence, intervalTick)

  internal fun markNotice(notification: Notification) {
    notification.extras.putString(RING_TASK, taskId)
    notification.extras.putString(RING_OCCURRENCE, occurrence)
    notification.extras.putBoolean(RING_INTERVAL, intervalTick)
  }

  internal fun markSounding(notification: Notification) {
    notification.flags = notification.flags or Notification.FLAG_INSISTENT
    markNotice(notification)
  }

  internal fun matchesSounding(notification: Notification): Boolean =
    notification.flags and Notification.FLAG_INSISTENT != 0 &&
      notification.extras?.getString(RING_TASK) == taskId &&
      notification.extras?.getString(RING_OCCURRENCE) == occurrence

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
    .put("intervalTick", true.takeIf { intervalTick })
    .put("snoozePressedAt", snoozePressedAt)
    .put("snoozeScopeKnown", true.takeIf { snoozeScopeKnown })

  /** The same alarm at another time (a snooze). */
  fun snoozeAt(time: Long, pressedAt: Long? = null): Alarm =
    Alarm(id, taskId, title, body, time, mode, snoozed = true, occurrence = occurrence,
      intervalTick = intervalTick, snoozePressedAt = pressedAt,
      snoozeScopeKnown = snoozeScopeKnown || pressedAt != null)

  fun snoozeReceipt(): JSONObject? = snoozePressedAt?.let { pressed ->
    JSONObject().put("taskId", taskId).put("action", "snooze").put("at", pressed)
      .put("deadline", at).put("occurrence", occurrence)
  }

  fun clearSnoozeReceipt(): Alarm = if (snoozePressedAt == null) this else
    Alarm(id, taskId, title, body, at, mode, snoozed, fired, legacySnooze, zoneId, occurrence,
      quietDeferred, intervalTick, snoozeScopeKnown = snoozeScopeKnown)

  fun markFired(): Alarm =
    Alarm(id, taskId, title, body, at, mode, snoozed, fired = true, zoneId = zoneId,
      occurrence = occurrence, intervalTick = intervalTick, snoozePressedAt = snoozePressedAt,
      snoozeScopeKnown = snoozeScopeKnown)

  fun withQuietDelay(value: Boolean): Alarm = if (quietDeferred == value) this else
    Alarm(id, taskId, title, body, at, mode, snoozed, fired, legacySnooze, zoneId, occurrence,
      value, intervalTick, snoozePressedAt, snoozeScopeKnown)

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
      occurrence = occurrence, quietDeferred = quietDeferred, intervalTick = intervalTick)
  }

  companion object {
    private const val RING_TASK = "app.taskies.alarm.ringTask"
    private const val RING_OCCURRENCE = "app.taskies.alarm.ringOccurrence"
    private const val RING_INTERVAL = "app.taskies.alarm.ringInterval"

    internal fun visibleNotice(id: Int, notification: Notification): Notice? {
      val extras = notification.extras ?: return null
      val taskId = extras.getString(RING_TASK)?.takeIf { it.isNotEmpty() } ?: return null
      return Notice(id, notification.`when`, taskId, extras.getString(RING_OCCURRENCE),
        extras.getBoolean(RING_INTERVAL))
    }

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
      intervalTick = item.optBoolean("intervalTick"),
      snoozePressedAt = if (item.isNull("snoozePressedAt")) null else item.getLong("snoozePressedAt"),
      snoozeScopeKnown = item.optBoolean("snoozeScopeKnown") || !item.isNull("snoozePressedAt"),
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
  const val INTERVAL_WAKE = "app.taskies.alarm.INTERVAL_WAKE"
  const val QUIET = "app.taskies.alarm.QUIET"
  const val COMPLETE = "app.taskies.alarm.COMPLETE"
  const val SNOOZE = "app.taskies.alarm.SNOOZE"
  const val SNOOZE_OPTIONS = "app.taskies.alarm.SNOOZE_OPTIONS"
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

  private data class Schedule(
    val rows: List<Alarm>,
    val quiet: ReminderQuietHours,
    val intervals: List<IntervalReminder> = emptyList(),
    val snoozeTime: String? = null,
  ) {
    fun pausedScopes() = intervals.filter { it.awaitingCompletion }.mapTo(mutableSetOf()) {
      it.key.taskId to it.key.occurrence
    }
  }

  private data class ReminderActions(
    val completions: Set<Pair<String, String?>>,
    val snoozes: Map<String, JSONObject>,
  ) {
    fun completes(taskId: String, occurrence: String?) = (taskId to occurrence) in completions
  }

  private data class IntervalDue(val interval: IntervalReminder, val nominal: LocalDateTime, val alarm: Alarm)
  private data class IntervalWake(val alarm: Alarm, val at: Long)

  /** Called when the person acts, so a running app takes the action at once. */
  @Volatile var listener: (() -> Unit)? = null

  // Scheduling

  /** Replaces the scheduled alarms with `alarms`. */
  fun replace(context: Context, alarms: List<Alarm>) {
    synchronized(lock) {
      val old = scheduled(context)
      install(context, old.rows, Schedule(alarms, old.quiet, snoozeTime = old.snoozeTime))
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
    intervals: String? = null,
    snoozeTime: String? = null,
  ) = synchronized(lock) {
    val current = occurrences?.let { JSONObject(it) }
    // A legacy null occurrence cannot tell us whether the task advanced. A newly committed
    // one-off snooze has a known null occurrence even after its action receipt is drained.
    fun matches(alarm: Alarm): Boolean =
      current == null || (alarm.occurrence == null && !alarm.snoozeScopeKnown) ||
        current.knownOccurrence(alarm.taskId) == alarm.occurrence
    val now = System.currentTimeMillis()
    val zone = TimeZone.getDefault()
    val stored = scheduled(context, zone)
    val (persisted, previousQuiet, previousIntervals) = stored
    val quiet = ReminderQuietHours(quietHours, zone)
    // Reject invalid settings before altering the current schedule.
    quiet.delay(now)
    val drafts = IntervalReminder.parse(intervals?.let(::JSONArray), quiet.localDateTime(now))
    // Preserve native receipts before any of the superseded alarm rows leave the schedule.
    val pending = reminderActions(queued(context, stored, checkpoint = true))
    cancelStaleNotices(context, persisted, taskIds, current)
    val byKey = previousIntervals.associateBy { it.key }
    // A full workspace snapshot confirms whether a drained Complete actually closed the task.
    // Without that snapshot, keep holding the same occurrence through the queue handoff.
    val previouslyPaused = if (current == null) stored.pausedScopes() else emptySet()
    val tracks = drafts.filter { draft ->
      draft.key.taskId in taskIds &&
        (current == null || current.knownOccurrence(draft.key.taskId) == draft.key.occurrence)
    }.map { draft ->
      draft.copy(cursor = byKey[draft.key]?.cursor ?: draft.cursor,
        awaitingCompletion = (draft.key.taskId to draft.key.occurrence) in previouslyPaused ||
          pending.completes(draft.key.taskId, draft.key.occurrence))
    }
    val paused = tracks.filter { it.awaitingCompletion }.mapTo(mutableSetOf()) {
      it.key.taskId to it.key.occurrence
    }
    fun blocked(alarm: Alarm): Boolean =
      (alarm.taskId to alarm.occurrence) in paused || pending.completes(alarm.taskId, alarm.occurrence)
    val boot = bootCount(context)
    val previous = read(context, RESTORED_BOOT)?.toIntOrNull()
    val recent = recentAlarms.filter(::matches).associateBy { it.id }
    val deferred = mutableSetOf<Int>()
    val activeRows = persisted.filter { alarm ->
      // A legacy timer may lack occurrence metadata, but stale delivery history cannot authorize opening a notice.
      matches(alarm) && (!alarm.fired || current == null ||
        alarm.occurrence == current.knownOccurrence(alarm.taskId))
    }
    val old = inCurrentZone(activeRows, pending, zone).map { alarm ->
      if (alarm.fired || alarm.at > now || alarm.taskId !in taskIds) return@map alarm
      if (alarm.snoozed) {
        // A refresh can run before Android delivers a retry whose persisted deadline passed.
        deferred += alarm.id
        return@map alarm
      }
      val wasQuiet = alarm.quietDeferred || previousQuiet.delay(alarm.at) > alarm.at || quiet.delay(now) > now
      if (!wasQuiet) return@map alarm
      val valid = recent[alarm.id]?.inZone(zone)?.takeIf {
        it.taskId == alarm.taskId && it.occurrence == alarm.occurrence && it.at == alarm.at
      }
      if (valid != null) deferred += alarm.id
      valid ?: alarm
    }
    val recovering = needsRecovery(context, boot, previous, now)
    val kept = old.filter { it.taskId in taskIds && it.fired &&
      (it.at > now - DELIVERY_HISTORY || it.snoozePressedAt != null) }
    val retries = old.asSequence()
      .filter { it.taskId in taskIds && quiet.wakeTime(it.at, now) > now && !it.fired }
      .filter { alarm ->
        val action = pending.snoozes[alarm.taskId]
        ((alarm.taskId to alarm.occurrence) in paused || !blocked(alarm)) &&
          (alarm.snoozed || alarm.isLegacySnooze(action))
      }
      .map { if (it.snoozed) it else it.snoozeAt(it.at) }
      .groupBy { it.taskId }
      .mapValues { (_, entries) -> entries.maxBy { it.at } }
      .toMutableMap()
    val overdueRetries = old.filter { it.snoozed && !it.fired && it.at <= now && it.id in deferred }
    val recentSnoozes = old.asSequence()
      .filter { it.snoozed && it.at <= now && (it.at > now - DELIVERY_HISTORY || it.snoozePressedAt != null) }
      .groupBy { it.taskId }
      .mapValues { (_, entries) -> entries.maxOf { it.at } }
    for (alarm in alarms.filter { it.snoozed && matches(it) }.sortedByDescending { it.at }) {
      val previous = recentSnoozes[alarm.taskId]
      if (alarm.taskId !in taskIds || quiet.wakeTime(alarm.at, now) <= now ||
        overdueRetries.any { it.taskId == alarm.taskId && it.occurrence == alarm.occurrence } ||
        (previous != null && (alarm.legacySnooze || alarm.at <= previous)) || blocked(alarm)
      ) continue
      retries.putIfAbsent(alarm.taskId, alarm.snoozeAt(alarm.at))
    }
    // Startup work can precede the boot broadcast. At other times, claim only
    // already scheduled alarms matched by a fresh read of the task's reminders.
    val checked = if (recovering || deferred.isNotEmpty()) {
      catchUp(context, Schedule(old, quiet, tracks, snoozeTime), pending, now, taskIds,
        includeIntervals = recovering || overdueRetries.isNotEmpty(),
        snoozing = retries.values.mapTo(mutableSetOf()) { it.taskId to it.occurrence }) {
        it.id in deferred || (recovering && !it.quietDeferred)
      }
    } else Schedule(old, quiet, tracks, snoozeTime)
    val claimed = checked.rows.filter {
      it.taskId in taskIds && it.fired &&
        (it.at > now - DELIVERY_HISTORY || it.snoozePressedAt != null || (recovering && it.snoozed))
    }
    val waiting = checked.rows.filter { alarm ->
      val wake = quiet.wakeTime(alarm.at, now)
      val retry = retries[alarm.taskId]?.let { quiet.wakeTime(it.at, now) } ?: now
      alarm.id in deferred && !alarm.fired && !alarm.snoozed && wake > retry &&
        !blocked(alarm)
    }
    val heldRetries = overdueRetries.filter { (it.taskId to it.occurrence) in paused &&
      retries[it.taskId]?.id != it.id }
    val known = (claimed + waiting + heldRetries + retries.values).mapTo(mutableSetOf()) { it.id }
    val next = alarms.map { it.inZone(zone) }.filter { alarm ->
      val wake = quiet.wakeTime(alarm.at, now)
      val retry = retries[alarm.taskId]?.let { quiet.wakeTime(it.at, now) } ?: now
      !alarm.snoozed && matches(alarm) && !blocked(alarm) &&
        alarm.id !in known && wake > retry
    }
    install(context, persisted, checked.copy(rows = claimed + retries.values + heldRetries + waiting + next), now)
    rememberBoot(context, boot)
  }

  private fun JSONObject?.knownOccurrence(taskId: String): String? =
    this?.takeUnless { it.isNull(taskId) }?.optString(taskId)?.ifEmpty { null }

  private fun cancelStaleNotices(
    context: Context, previous: List<Alarm>, taskIds: Set<String>, current: JSONObject?,
  ) {
    val manager = context.getSystemService(NotificationManager::class.java)
    // Run before catch-up posts anything. A newer delivery can reuse an interval's notification ID.
    val obsolete = manager.activeNotifications.mapNotNull { posted ->
      if (posted.tag != null) return@mapNotNull null
      val notification = posted.notification
      val saved = previous.singleOrNull { it.fired && it.id == posted.id && it.at == notification.`when` }?.notice()
      val marked = Alarm.visibleNotice(posted.id, notification)
      val notice = if (marked != null) {
        saved?.takeIf { it.taskId == marked.taskId && it.occurrence == marked.occurrence } ?: marked
      } else {
        // Older versions only marked loud notices. Use a matching alarm and the reminder category.
        saved?.takeIf {
          notification.category == NotificationCompat.CATEGORY_REMINDER ||
            notification.category == NotificationCompat.CATEGORY_ALARM
        }
      } ?: return@mapNotNull null
      val occurrence = current.knownOccurrence(notice.taskId)
      notice.takeIf { it.taskId !in taskIds || (current != null && occurrence != it.occurrence) }
    }
    // No task action is implied by reconciling obsolete notices.
    ReminderNotifications.cancel(context, obsolete.mapTo(mutableSetOf()) { it.id })
    for (notice in obsolete) {
      cancelQuietTimer(context, notice)
      AlarmActivity.close(notice)
    }
  }

  private fun install(
    context: Context,
    old: List<Alarm>,
    next: Schedule,
    after: Long = System.currentTimeMillis(),
    keepDueTimers: Boolean = false,
  ) {
    val quiet = next.quiet
    val paused = next.pausedScopes()
    val pending = reminderActions(queued(context))
    val timers = next.rows.filter { !it.fired && (it.taskId to it.occurrence) !in paused &&
      !pending.completes(it.taskId, it.occurrence) }
    // A permission refresh must not remove a due timer Android is about to deliver.
    val due = if (keepDueTimers) timers.filter { quiet.wakeTime(it.at, after) <= after }
      .associateBy { it.id } else emptyMap()
    // Cancel only the delivery timer. A notification already ringing owns its quiet timer.
    val manager = context.getSystemService(AlarmManager::class.java)
    for (alarm in old) {
      if (!alarm.fired && due[alarm.id]?.at != alarm.at) manager.cancel(broadcast(context, FIRE, alarm))
    }
    save(context, next.copy(rows = next.rows.map { alarm ->
      alarm.withQuietDelay(!alarm.fired && quiet.wakeTime(alarm.at, after) > alarm.at)
    }))
    for (alarm in timers) {
      val wake = quiet.wakeTime(alarm.at, after)
      if (wake > after) schedule(context, alarm, wake)
    }
    armIntervals(context, next, after)
  }

  private fun reminderActions(actions: JSONArray): ReminderActions {
    val completions = mutableSetOf<Pair<String, String?>>()
    val snoozes = mutableMapOf<String, JSONObject>()
    for (index in 0 until actions.length()) {
      val action = actions.optJSONObject(index) ?: continue
      val taskId = action.optString("taskId")
      when (action.optString("action")) {
        "complete" -> completions += taskId to action.knownOccurrence("occurrence")
        "snooze" -> snoozes[taskId] = action
      }
    }
    return ReminderActions(completions, snoozes)
  }

  // #343 already persisted the exact retry, without an explicit snooze marker.
  private fun Alarm.isLegacySnooze(action: JSONObject?): Boolean =
    occurrence == null && action != null && !action.has("occurrence") &&
      action.optString("action") == "snooze" && !action.has("deadline") &&
      at == action.optLong("at") + SNOOZE_MINUTES * 60_000L

  private fun inCurrentZone(
    alarms: List<Alarm>,
    actions: ReminderActions,
    zone: TimeZone,
  ): List<Alarm> = alarms.map {
    if (!it.snoozed && !it.fired && it.isLegacySnooze(actions.snoozes[it.taskId])) it.snoozeAt(it.at)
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
    val stored = scheduled(context, zone)
    val (old, quiet) = stored
    val pending = reminderActions(queued(context))
    val alarms = inCurrentZone(old, pending, zone)
    val boot = bootCount(context)
    val previous = read(context, RESTORED_BOOT)?.toIntOrNull()
    val recovering = needsRecovery(context, boot, previous, now)
    val futureSnoozes = alarms.filter { it.snoozed && !it.fired && quiet.wakeTime(it.at, now) > now }
      .groupBy { it.taskId to it.occurrence }.mapValues { (_, entries) -> entries.maxBy { it.at } }
    val restoreMissed = afterBoot && (boot == null || boot != previous)
    val dueRetry = !recovering && alarms.any { it.snoozed && !it.fired && quiet.wakeTime(it.at, now) <= now }
    val claimed = if (restoreMissed || dueRetry) {
      catchUp(context, stored.copy(rows = alarms), pending, now) { restoreMissed || it.snoozed }
    } else stored.copy(rows = alarms)
    val paused = claimed.pausedScopes()
    val next = claimed.rows.filter { alarm ->
      val scope = alarm.taskId to alarm.occurrence
      if (scope in paused || pending.completes(alarm.taskId, alarm.occurrence)) {
        return@filter alarm.fired || (scope in paused && alarm.snoozed)
      }
      val snooze = futureSnoozes[alarm.taskId to alarm.occurrence]
      alarm.fired || snooze == null || alarm === snooze || (!alarm.snoozed &&
        quiet.wakeTime(alarm.at, now) > quiet.wakeTime(snooze.at, now))
    }
    install(context, old, claimed.copy(rows = next), now, keepDueTimers = !afterBoot)
    // A permission or package broadcast can precede BOOT_COMPLETED. Leave the
    // previous boot marker in place until the missed alarms are actually claimed.
    if (afterBoot || !recovering) rememberBoot(context, boot)
    else if (previous == null && boot != null) rememberBoot(context, boot - 1)
  }

  private fun catchUp(
    context: Context,
    schedule: Schedule,
    pending: ReminderActions,
    now: Long,
    activeTasks: Set<String>? = null,
    includeIntervals: Boolean = true,
    snoozing: Set<Pair<String, String?>> = emptySet(),
    claim: (Alarm) -> Boolean = { true },
  ): Schedule {
    val quiet = schedule.quiet
    val delivered = schedule.rows.filter { it.fired }.groupBy { it.taskId to it.occurrence }
      .mapValues { (_, entries) -> entries.maxOf { it.at } }
    val paused = schedule.pausedScopes()
    val regular = schedule.rows.filter {
      !it.fired && claim(it) && quiet.wakeTime(it.at, now) <= now &&
        (activeTasks == null || it.taskId in activeTasks) && (it.taskId to it.occurrence) !in paused &&
        !pending.completes(it.taskId, it.occurrence)
    }
    val intervalDue = if (includeIntervals) dueIntervals(schedule, pending, now, activeTasks) else emptyList()
    val due = (regular + intervalDue.map { it.alarm }).groupBy { it.taskId }
    val byTask = intervalDue.groupBy { it.alarm.taskId }
    var result = schedule
    for ((taskId, entries) in due) {
      // At the same effective time Snooze wins. At the same raw time prefer an ordinary reminder.
      val latest = entries.maxWith(compareBy<Alarm> { quiet.delay(it.at) }
        .thenBy { (quiet.enabled || taskId in byTask) && it.snoozed }
        .thenBy { it.at }.thenBy { !it.intervalTick })
      val cursors = byTask[taskId].orEmpty().associate { it.interval.key to it.nominal }
      val waitsForSnooze = (taskId to latest.occurrence) in snoozing || schedule.rows.any {
        !it.fired && it.taskId == taskId && it.occurrence == latest.occurrence &&
          (it.snoozed || it.isLegacySnooze(pending.snoozes[taskId])) && quiet.wakeTime(it.at, now) > now
      }
      val intervalTick = latest.intervalTick && latest !in regular
      val canRing = !waitsForSnooze &&
        latest.at > (delivered[taskId to latest.occurrence] ?: Long.MIN_VALUE) &&
        (!intervalTick || !isSounding(context, latest))
      val rows = result.rows.map { if (it in entries) it.markFired() else it }
      val history = if (canRing && intervalTick) {
        rows.filterNot { it.fired && it.intervalTick && it.taskId == taskId &&
          it.occurrence == latest.occurrence && it.snoozePressedAt == null } + latest.markFired()
      } else rows
      result = result.copy(rows = history, intervals = result.intervals.map { interval ->
        cursors[interval.key]?.let { interval.copy(cursor = it) } ?: interval
      })
      // Persist history and the nominal interval claims together before posting.
      save(context, result)
      if (canRing) deliver(context, latest)
    }
    return result
  }

  private fun isSounding(context: Context, alarm: Alarm): Boolean =
    context.getSystemService(NotificationManager::class.java).activeNotifications.any {
      alarm.matchesSounding(it.notification)
    }

  private fun dueIntervals(
    schedule: Schedule, pending: ReminderActions, now: Long, activeTasks: Set<String>?,
  ): List<IntervalDue> {
    val quiet = schedule.quiet
    val tracks = schedule.intervals.filter { item ->
      !item.awaitingCompletion && (activeTasks == null || item.key.taskId in activeTasks) &&
        !pending.completes(item.key.taskId, item.key.occurrence)
    }
    return tracks.zip(IntervalNative.ticks(tracks, quiet.localDateTime(now))).mapNotNull { (item, ticks) ->
      val nominal = ticks.latest?.takeIf { it > item.cursor } ?: return@mapNotNull null
      val at = quiet.epoch(nominal)
      if (quiet.wakeTime(at, now) > now) null else IntervalDue(item, nominal, item.alarm(at))
    }
  }

  private fun armIntervals(context: Context, schedule: Schedule, now: Long) {
    val manager = context.getSystemService(AlarmManager::class.java)
    val intent = Intent(context, AlarmReceiver::class.java).setAction(INTERVAL_WAKE)
    val quiet = schedule.quiet
    val snoozed = schedule.rows.asSequence().filter {
      it.snoozed && !it.fired && quiet.wakeTime(it.at, now) > now
    }.map { it.taskId to it.occurrence }.toSet()
    val pending = reminderActions(queued(context))
    val tracks = schedule.intervals.filter {
      !it.awaitingCompletion && !pending.completes(it.key.taskId, it.key.occurrence) &&
        (it.key.taskId to it.key.occurrence) !in snoozed
    }
    val next = tracks.zip(IntervalNative.ticks(tracks, quiet.localDateTime(now))).mapNotNull { (item, ticks) ->
      val nominal = listOfNotNull(ticks.latest, ticks.next).filter { it > item.cursor }
        .minByOrNull { quiet.wakeTime(it, now) } ?: return@mapNotNull null
      IntervalWake(item.alarm(quiet.epoch(nominal)), quiet.wakeTime(nominal, now))
    }.minWithOrNull(compareBy<IntervalWake> { it.at }.thenByDescending { it.alarm.loud })
    if (next == null) {
      val old = PendingIntent.getBroadcast(context, 0, intent,
        PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE) ?: return
      manager.cancel(old)
      old.cancel()
      return
    }
    val wake = PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    scheduleWake(context, manager, wake, maxOf(now, next.at), next.alarm)
  }

  /** Reproject local interval times immediately after a clock or zone change. */
  fun rearmIntervals(context: Context) = synchronized(lock) {
    armIntervals(context, scheduled(context), System.currentTimeMillis())
  }

  /** A closed app can advance its compact interval schedule without opening a WebView. */
  fun ringIntervals(context: Context) = synchronized(lock) {
    val now = System.currentTimeMillis()
    val stored = scheduled(context)
    val pending = reminderActions(queued(context))
    val active = dueIntervals(stored, pending, now, null).mapTo(mutableSetOf()) { it.alarm.taskId }
    val result = if (active.isEmpty()) stored else {
      catchUp(context, stored, pending, now, active) {
        it.inZone(TimeZone.getDefault()).at == it.at
      }
    }
    armIntervals(context, result, now)
  }

  private fun scheduleFile(context: Context) = AtomicFile(File(context.filesDir, SCHEDULED))

  private fun save(context: Context, schedule: Schedule) {
    val rows = JSONArray(schedule.rows.map { it.json() })
    val payload = if (schedule.quiet.enabled || schedule.intervals.isNotEmpty() || schedule.snoozeTime != null) {
      JSONObject().put("alarms", rows).put("quietHours", schedule.quiet.settings)
        .put("snoozeTime", schedule.snoozeTime)
        .put("intervals", JSONArray(schedule.intervals.map { it.json() }).takeIf { schedule.intervals.isNotEmpty() })
    } else rows
    writeAtomic(scheduleFile(context), payload.toString())
  }

  private fun writeAtomic(file: AtomicFile, text: String) {
    val stream = file.startWrite()
    try {
      stream.write(text.toByteArray())
      file.finishWrite(stream)
    } catch (error: Exception) {
      file.failWrite(stream)
      throw error
    }
  }

  private fun scheduled(context: Context, zone: TimeZone = TimeZone.getDefault()): Schedule {
    return try {
      val text = scheduleFile(context).readFully().toString(Charsets.UTF_8)
      val envelope = text.takeIf { it.trimStart().startsWith("{") }?.let(::JSONObject)
      Schedule(Alarm.list(text), ReminderQuietHours(envelope?.optJSONObject("quietHours"), zone),
        IntervalReminder.parse(envelope?.optJSONArray("intervals")),
        envelope?.optString("snoozeTime")?.ifEmpty { null })
    } catch (_: FileNotFoundException) {
      Schedule(emptyList(), ReminderQuietHours(zone = zone))
    } catch (_: org.json.JSONException) {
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
    scheduleWake(context, manager, fire, wake, alarm)
  }

  private fun scheduleWake(context: Context, manager: AlarmManager, wake: PendingIntent, at: Long, alarm: Alarm) {
    if (exact(context)) {
      try {
        if (alarm.loud) manager.setAlarmClock(AlarmManager.AlarmClockInfo(at, open(context, alarm)), wake)
        else manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, wake)
        return
      } catch (_: SecurityException) {
        // Exact permission was revoked during scheduling.
      }
    }
    manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, wake)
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
    val schedule = scheduled(context, zone)
    val (all, quiet) = schedule
    val stored = all.find {
      it.id == alarm.id && it.taskId == alarm.taskId && it.at == alarm.at && !it.fired
    } ?: return@synchronized
    val pending = reminderActions(queued(context))
    if (pending.completes(stored.taskId, stored.occurrence) ||
      (stored.taskId to stored.occurrence) in schedule.pausedScopes()
    ) return@synchronized
    val now = System.currentTimeMillis()
    val current = inCurrentZone(listOf(stored), pending, zone).single()
    val adjusted = all.map { if (it === stored) current else it }
    val wake = quiet.wakeTime(current.at, now)
    if (wake > now) {
      val postponed = current.withQuietDelay(wake > current.at)
      if (postponed !== stored) save(context, schedule.copy(rows = adjusted.map {
        if (it === current) postponed else it
      }))
      schedule(context, postponed, wake)
      return@synchronized
    }
    if (quiet.enabled || schedule.intervals.any { it.key.taskId == current.taskId }) {
      val result = catchUp(context, schedule.copy(rows = adjusted), pending, now, setOf(current.taskId)) {
        // A zone change cannot claim a different alarm's stale broadcast.
        it.inZone(zone).at == it.at
      }
      armIntervals(context, result, now)
      return@synchronized
    }
    val newer = all.any {
      it.taskId == current.taskId && it.occurrence == current.occurrence && it.fired && it.inZone(zone).at >= current.at
    }
    val futureSnooze = all.any {
      !it.fired && it.taskId == current.taskId && it.occurrence == current.occurrence && it.at > now &&
        (it.snoozed || it.isLegacySnooze(pending.snoozes[it.taskId]))
    }
    save(context, schedule.copy(rows = adjusted.map { if (it === current) it.markFired() else it }))
    if (!newer && !futureSnooze) deliver(context, current)
  }

  private fun deliver(context: Context, alarm: Alarm) {
    ensureChannels(context)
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
      ReminderNotifications.child(builder)
        .setCategory(NotificationCompat.CATEGORY_REMINDER)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setAutoCancel(true)
        .addAction(0, "Snooze Options", snoozeOptions(context, alarm))
    }
    val notification = builder.build()
    // Insistent: the sound and vibration repeat until the notification is handled.
    if (alarm.loud) alarm.markSounding(notification) else alarm.markNotice(notification)
    ReminderNotifications.post(context, alarm.id, notification)
    if (alarm.mode == "fiveTimes") later(context, QUIET, alarm, System.currentTimeMillis() + FIVE_MINUTES)
  }

  /** "Ring five times" is over: the reminder stays in the shade, without sound. */
  fun quiet(context: Context, alarm: Alarm) = synchronized(lock) {
    val manager = context.getSystemService(NotificationManager::class.java)
    val current = manager.activeNotifications.firstOrNull { it.tag == null && it.id == alarm.id }?.notification
      ?: return@synchronized
    if (!currentNotice(context, alarm, scheduled(context))) return@synchronized
    if (alarm.intervalTick && (!alarm.matchesSounding(current) || current.`when` != alarm.at)) {
      return@synchronized
    }
    ensureChannels(context)
    val notification = ReminderNotifications.child(NotificationCompat.Builder(context, REMINDERS))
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
      .addAction(0, "Snooze Options", snoozeOptions(context, alarm))
      .build()
    alarm.markNotice(notification)
    ReminderNotifications.post(context, alarm.id, notification)
    AlarmActivity.close(alarm.id)
  }

  /**
   * The person acted on a ringing alarm (`complete`, `snooze`, `dismiss`, or `open`): the sound
   * stops, and the action waits for the web app. A snooze also rings again in 15 minutes, so it
   * rings with the app closed.
   */
  fun act(context: Context, alarm: Alarm, action: String) {
    if (action == "snooze") {
      snooze(context, alarm, SnoozeOption.FIFTEEN_MINUTES)
      return
    }
    val now = System.currentTimeMillis()
    synchronized(lock) {
      val complete = action == "complete"
      val persisted = if (complete) scheduled(context) else null
      val previous = persisted?.rows.orEmpty()
      val intervals = persisted?.intervals.orEmpty()
      val stale = complete && alarm.occurrence != null &&
        previous.none { it.taskId == alarm.taskId && it.occurrence == alarm.occurrence } &&
        intervals.none { it.matches(alarm.taskId, alarm.occurrence) }
      if (!stale || previous.none { it.id == alarm.id }) clearRing(context, alarm)
      if (stale) return
      val queue = queued(context)
      val item = JSONObject().put("taskId", alarm.taskId).put("action", action).put("at", now)
      if (complete) item.put("occurrence", alarm.occurrence)
      queue.put(item)
      write(context, QUEUE, queue.toString())
      if (persisted != null && complete) {
        val marked = intervals.map {
          if (it.matches(alarm.taskId, alarm.occurrence)) it.copy(awaitingCompletion = true) else it
        }
        if (marked != intervals) {
          val cancelled = previous.filter {
            !it.fired && it.taskId == alarm.taskId && it.occurrence == alarm.occurrence
          }
          val next = persisted.copy(rows = previous - cancelled.filterNot { it.snoozed }.toSet(), intervals = marked)
          save(context, next)
          for (timer in cancelled) cancel(context, timer)
          armIntervals(context, next, now)
        }
      }
    }
    listener?.invoke()
  }

  /** Resolve the choice once, then commit the absolute timer and its receipt before handling the ring. */
  internal fun snooze(
    context: Context, alarm: Alarm, choice: SnoozeOption, local: LocalDateTime? = null,
  ): SnoozeResult {
    val result = synchronized(lock) {
      val now = System.currentTimeMillis()
      val stored = scheduled(context)
      val queue = queued(context, stored)
      if (!currentNotice(context, alarm, stored) || (alarm.taskId to alarm.occurrence) in stored.pausedScopes() ||
        reminderActions(queue).completes(alarm.taskId, alarm.occurrence)
      ) return@synchronized SnoozeResult.STALE
      val deadline = SnoozeDeadline.resolve(choice, local, now, stored.snoozeTime)
        ?: return@synchronized SnoozeResult.INVALID_TIME
      val retry = alarm.snoozeAt(deadline, now)
      val quiet = stored.quiet
      val wake = quiet.wakeTime(retry.at, now)
      val superseded = stored.rows.filter {
        it.taskId == alarm.taskId && it.occurrence == alarm.occurrence &&
          (it.id == alarm.id || it.snoozed || (!it.fired && quiet.wakeTime(it.at, now) <= wake))
      }
      val next = stored.copy(rows = stored.rows - superseded.toSet() + retry.withQuietDelay(wake > retry.at))
      try {
        save(context, next)
      } catch (_: IOException) {
        return@synchronized SnoozeResult.FAILED
      }
      try {
        schedule(context, retry, wake)
      } catch (_: RuntimeException) {
        // Leave the original ring in place if Android cannot arm the replacement.
        try {
          save(context, stored)
        } catch (_: IOException) {
          // A later restore can still recover the last committed schedule.
        }
        return@synchronized SnoozeResult.FAILED
      }
      for (old in superseded) if (!old.fired && old.id != retry.id) cancel(context, old)
      armIntervals(context, next, now)
      // Keep the existing action file available. The saved retry can reproduce this receipt if the write fails.
      try {
        write(context, QUEUE, queue.put(retry.snoozeReceipt()).toString())
      } catch (_: IOException) {
        // The schedule already contains the receipt.
      }
      clearRing(context, alarm)
      SnoozeResult.SCHEDULED
    }
    if (result == SnoozeResult.SCHEDULED) listener?.invoke()
    return result
  }

  internal fun canOpenNotice(context: Context, alarm: Alarm): Boolean = synchronized(lock) {
    currentNotice(context, alarm, scheduled(context))
  }

  private fun currentNotice(context: Context, alarm: Alarm, stored: Schedule): Boolean {
    val active = context.getSystemService(NotificationManager::class.java).activeNotifications
      .firstOrNull { it.tag == null && it.id == alarm.id }?.notification
    if (active != null && (active.`when` != alarm.at ||
        Alarm.visibleNotice(alarm.id, active)?.matches(alarm) == false)
    ) return false
    return stored.rows.any {
      it.id == alarm.id && it.taskId == alarm.taskId && it.occurrence == alarm.occurrence &&
        (it.at == alarm.at || (active != null && it.fired && !it.snoozed))
    }
  }

  private fun clearRing(context: Context, alarm: Alarm) {
    ReminderNotifications.cancel(context, alarm.id)
    cancelQuietTimer(context, alarm.notice())
    AlarmActivity.close(alarm.id)
  }

  private fun cancelQuietTimer(context: Context, notice: Alarm.Notice) {
    val timeout = PendingIntent.getBroadcast(context, notice.id, alarmIntent(context, QUIET, notice),
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE)
    if (timeout != null) context.getSystemService(AlarmManager::class.java).cancel(timeout)
  }

  /** The actions the web app has not taken yet, oldest first; empties the queue. */
  fun take(context: Context): JSONArray = synchronized(lock) {
    val stored = scheduled(context)
    val queue = queued(context, stored)
    val actions = reminderActions(queue)
    if (actions.completions.isNotEmpty() || actions.snoozes.isNotEmpty()) {
      // Mark an older persisted retry before the action that identifies it leaves this queue.
      val marked = stored.rows.map {
        if (!it.snoozed && !it.fired && it.isLegacySnooze(actions.snoozes[it.taskId])) it.snoozeAt(it.at)
        else it.clearSnoozeReceipt()
      }
      // Carry the pause across queue handoff until the workspace supplies a fresh snapshot.
      val paused = stored.intervals.map {
        if (actions.completes(it.key.taskId, it.key.occurrence)) it.copy(awaitingCompletion = true) else it
      }
      val next = stored.copy(rows = marked, intervals = paused)
      // During handoff there is always a recoverable copy until the normal queue is drained.
      if (stored.rows.any { it.snoozePressedAt != null }) write(context, QUEUE, queue.toString())
      if (next != stored) save(context, next)
      if (paused != stored.intervals) armIntervals(context, next, System.currentTimeMillis())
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

  private fun queued(
    context: Context, stored: Schedule = scheduled(context), checkpoint: Boolean = false,
  ): JSONArray {
    val recovered = stored.rows.mapNotNull(Alarm::snoozeReceipt)
    val queue = try {
      JSONArray(read(context, QUEUE) ?: "[]")
    } catch (error: org.json.JSONException) {
      if (checkpoint && recovered.isNotEmpty()) throw error
      JSONArray()
    }
    if (recovered.isEmpty()) return queue
    val actions = (0 until queue.length()).mapNotNull(queue::optJSONObject)
    fun samePress(first: JSONObject, second: JSONObject) =
      first.optString("action") == "snooze" &&
        first.optString("taskId") == second.optString("taskId") &&
        first.optString("occurrence") == second.optString("occurrence") &&
        first.optLong("at") == second.optLong("at") &&
        (first.isNull("deadline") || first.optLong("deadline") == second.optLong("deadline"))
    val missing = recovered.filter { receipt -> actions.none { samePress(it, receipt) } }
    val combined = JSONArray(actions.map { queued ->
      recovered.firstOrNull { samePress(queued, it) } ?: queued
    } + missing)
    if (checkpoint && combined.toString() != queue.toString()) {
      writeAtomic(AtomicFile(File(context.filesDir, QUEUE)), combined.toString())
    }
    return combined
  }

  /** An intent from a ringing alarm opened the app: the alarm counts as handled. */
  fun opened(context: Context, intent: Intent?) {
    val alarm = Alarm.parse(intent?.getStringExtra(EXTRA_ALARM)) ?: return
    intent?.removeExtra(EXTRA_ALARM)
    act(context, alarm, "open")
  }

  // Android plumbing

  internal fun ensureChannels(context: Context) {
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

  private fun later(context: Context, action: String, alarm: Alarm, time: Long) {
    val manager = context.getSystemService(AlarmManager::class.java)
    val intent = broadcast(context, action, alarm)
    if (exact(context)) {
      manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, intent)
    } else {
      manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, intent)
    }
  }

  private fun alarmIntent(context: Context, action: String, notice: Alarm.Notice): Intent =
    Intent(context, AlarmReceiver::class.java).setAction(action).apply {
      // An old timeout must keep its own payload when an interval reuses its notification ID.
      if (action == QUIET && notice.intervalTick) addCategory("$QUIET.${notice.at}")
    }

  /** A broadcast to AlarmReceiver; the action and the alarm id tell intents apart. */
  private fun broadcast(context: Context, action: String, alarm: Alarm): PendingIntent {
    val intent = alarmIntent(context, action, alarm.notice()).putExtra(EXTRA_ALARM, alarm.json().toString())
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

  /** The quiet reminder's third action opens the chooser directly. */
  private fun snoozeOptions(context: Context, alarm: Alarm): PendingIntent {
    val intent = Intent(context, AlarmActivity::class.java).setAction(SNOOZE_OPTIONS)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      .putExtra(EXTRA_ALARM, alarm.json().toString())
    return PendingIntent.getActivity(
      context, alarm.id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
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
