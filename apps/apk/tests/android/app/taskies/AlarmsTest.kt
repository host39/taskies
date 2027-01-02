package app.taskies

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContextWrapper
import android.content.Intent
import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.TimeZone
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AlarmsTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val directory = File(app.cacheDir, "alarms-${UUID.randomUUID()}")
  private val context = object : ContextWrapper(app) {
    override fun getFilesDir(): File = directory
  }

  // The app schedules nonnegative IDs. Use separate request codes and private test files.
  private fun fire(id: Int): PendingIntent? = PendingIntent.getBroadcast(
    context,
    id,
    Intent(context, AlarmReceiver::class.java).setAction(Alarms.FIRE),
    PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
  )

  private val saved get() = File(directory, "alarms.json")

  private fun fromEarlierBoot() {
    val boot = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT)
    File(directory, "alarm-restored-boot").writeText((boot - 1).toString())
  }

  private fun notifications() = context.getSystemService(NotificationManager::class.java)

  @Test
  fun exactAlarmPermissionGrantLeavesAFreshProfileEmpty() {
    check(directory.mkdir())
    try {
      val grant = Intent("android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED")
      AlarmRestoreReceiver().onReceive(context, grant)
      assertEquals(emptyList<String>(), directory.list()?.toList())
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun snoozeSurvivesBootBeforeTheAppTakesItsActions() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val old = Alarm(-101, "walk", "Walk", "Due", now - 60_000L, "once")
    val other = Alarm(-102, "water", "Water plants", "Due", now + 3_600_000L, "once")
    try {
      Alarms.replace(context, listOf(old, other))
      Alarms.act(context, old, "snooze")
      // Discard the system timers, then use the real boot receiver without opening Taskies.
      requireNotNull(fire(old.id)).cancel()
      requireNotNull(fire(other.id)).cancel()
      assertNull(fire(old.id))
      AlarmRestoreReceiver().onReceive(context, Intent(Intent.ACTION_BOOT_COMPLETED))
      assertNotNull(fire(old.id))
      assertNotNull(fire(other.id))

      val actions = acknowledgeAlarmActions(context)
      assertEquals(1, actions.length())
      val action = actions.getJSONObject(0)
      assertEquals("snooze", action.getString("action"))
      assertEquals(old.taskId, action.getString("taskId"))
      val saved = Alarm.list(File(directory, "alarms.json").readText())
      assertEquals(2, saved.size)
      assertEquals(other.at, saved.single { it.id == other.id }.at)
      val retry = saved.single { it.id == old.id }
      assertEquals(action.getLong("at") + Alarms.SNOOZE_MINUTES * 60_000L, retry.at)
    } finally {
      Alarms.replace(context, emptyList())
      fire(old.id)?.cancel()
      fire(other.id)?.cancel()
      directory.deleteRecursively()
    }
  }

  @Test
  fun bootClaimsMissedReminderAndSnoozeOnlyOnceWithoutConsumingActions() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val older = Alarm(-107, "walk", "Walk", "Start", now - 120_000L, "once")
    val missed = Alarm(-108, "walk", "Walk", "Due", now - 60_000L, "once")
    val snooze = Alarm(-109, "water", "Water", "Snoozed reminder", now - 30_000L, "once", snoozed = true)
    val handled = Alarm(-110, "finish", "Finish", "Due", now - 30_000L, "once", fired = true)
    val completed = Alarm(-111, "call", "Call", "Due", now - 30_000L, "once")
    val next = Alarm(-112, "read", "Read", "Due", now + 3_600_000L, "once")
    val behindHandled = Alarm(-113, "finish", "Finish", "Old", now - 120_000L, "once")
    val behindSnooze = Alarm(-114, "later", "Later", "Due", now - 60_000L, "once")
    val futureSnooze = Alarm(-115, "later", "Later", "Snoozed reminder", now + 840_000L, "once", snoozed = true)
    val dueBeforeSnooze = Alarm(-116, "later", "Later", "Before retry", now + 120_000L, "once")
    val queued = File(directory, "alarm-actions.json")
    val notifications = context.getSystemService(NotificationManager::class.java)
    val alarms = listOf(older, missed, snooze, handled, completed, next, behindHandled,
      behindSnooze, futureSnooze, dueBeforeSnooze)
    try {
      Alarms.replace(context, alarms)
      fromEarlierBoot()
      Alarms.act(context, completed, "complete")
      val actions = JSONArray(queued.readText()).put(
        JSONObject().put("taskId", "later").put("action", "snooze").put("at", now - 60_000L).put("deadline", futureSnooze.at),
      ).toString()
      queued.writeText(actions)
      fire(next.id)?.cancel()
      fire(futureSnooze.id)?.cancel()

      AlarmRestoreReceiver().onReceive(context, Intent(Intent.ACTION_MY_PACKAGE_REPLACED))
      assertEquals(setOf(handled.id), Alarm.list(saved.readText()).filter { it.fired }.map { it.id }.toSet())
      val boot = Intent(Intent.ACTION_BOOT_COMPLETED)
      AlarmRestoreReceiver().onReceive(context, boot)
      assertEquals(
        setOf(older.id, missed.id, snooze.id, handled.id, behindHandled.id),
        Alarm.list(saved.readText()).filter { it.fired }.map { it.id }.toSet(),
      )
      assertNotNull(fire(next.id))
      assertNotNull(fire(futureSnooze.id))
      assertEquals(actions, queued.readText())
      val restored = saved.readText()
      AlarmRestoreReceiver().onReceive(context, boot)
      assertEquals(restored, saved.readText())
      assertEquals(actions, queued.readText())
    } finally {
      Alarms.replace(context, emptyList())
      for (alarm in alarms) {
        notifications.cancel(alarm.id)
        fire(alarm.id)?.cancel()
      }
      directory.deleteRecursively()
    }
  }

  @Test
  fun startupRefreshClaimsMissedAlarmsBeforeTheBootReceiver() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val missed = Alarm(-117, "keep", "Keep", "Due", now - 60_000L, "once")
    val removed = Alarm(-118, "remove", "Remove", "Due", now - 60_000L, "once")
    val snooze = Alarm(-119, "snooze", "Retry", "Snooze", now - 60_000L, "nonstop", snoozed = true)
    val alarms = listOf(missed, removed, snooze)
    try {
      Alarms.replace(context, alarms)
      fromEarlierBoot()
      Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = setOf(missed.taskId, snooze.taskId)))
      val claimed = saved.readText()
      assertEquals(setOf(missed.id, snooze.id), Alarm.list(claimed).filter { it.fired }.map { it.id }.toSet())
      AlarmRestoreReceiver().onReceive(context, Intent(Intent.ACTION_BOOT_COMPLETED))
      assertEquals(claimed, saved.readText())
    } finally {
      Alarms.replace(context, emptyList())
      alarms.forEach { notifications().cancel(it.id) }
      directory.deleteRecursively()
    }
  }

  @Test
  fun staleFireCannotRingBeforeItsWallClockTimeInTheNewZone() {
    check(directory.mkdir())
    val original = TimeZone.getDefault()
    val now = System.currentTimeMillis()
    val alarm = Alarm(-120, "change-zone", "Zone", "Due", now - 60_000L, "once")
    try {
      TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
      Alarms.replace(context, listOf(alarm.inZone(TimeZone.getDefault())))
      TimeZone.setDefault(TimeZone.getTimeZone("GMT-02:00"))
      Alarms.ring(context, alarm)
      val shifted = Alarm.list(saved.readText()).single()
      assertEquals(alarm.at + 7_200_000L, shifted.at)
      assertEquals(false, shifted.fired)
      assertNotNull(fire(alarm.id))
    } finally {
      TimeZone.setDefault(original)
      Alarms.replace(context, emptyList())
      notifications().cancel(alarm.id)
      fire(alarm.id)?.cancel()
      directory.deleteRecursively()
    }
  }

  @Test
  fun rebasingMatchesLocalDateOnDstOverlapAndGap() {
    val utc = TimeZone.getTimeZone("UTC")
    val losAngeles = TimeZone.getTimeZone("America/Los_Angeles")
    for ((wall, expected) in listOf(
      "2027-11-07T01:30:00Z" to "2027-11-07T08:30:00Z",
      "2027-03-14T02:30:00Z" to "2027-03-14T10:30:00Z",
    )) {
      val ordinary = Alarm(-121, "dst", "DST", "Due", Instant.parse(wall).toEpochMilli(), "once")
      assertEquals(Instant.parse(expected).toEpochMilli(), ordinary.inZone(utc).inZone(losAngeles).at)
      assertEquals(ordinary.at, ordinary.snoozeAt(ordinary.at).inZone(losAngeles).at)
    }
  }

  @Test
  fun quietWindowsUseTheAndroidZoneAndCrossMidnight() {
    val options = JSONObject().put("start", "22:00:00").put("end", "07:00:00")
    val zone = TimeZone.getTimeZone("America/Los_Angeles")
    val quiet = ReminderQuietHours(options, zone)
    val evening = Instant.parse("2027-03-14T06:00:00Z").toEpochMilli()
    // The projected local 07:00 end is an hour earlier after spring forward.
    val morning = Instant.parse("2027-03-14T14:00:00Z").toEpochMilli()
    assertEquals(evening - 1, quiet.delay(evening - 1))
    assertEquals(morning, quiet.delay(evening))
    assertEquals(morning, quiet.delay(morning - 1))
    assertEquals(morning, quiet.delay(morning))
    assertEquals(morning, quiet.wakeTime(evening - 60_000, evening))
  }

  @Test
  fun activeQuietHoursHoldDeliveryAndAnAbsoluteSnoozeThroughBoot() {
    check(directory.mkdir())
    val original = TimeZone.getDefault()
    TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
    val now = Instant.now()
    val raw = now.plusSeconds(90).toEpochMilli()
    val quietEnd = now.plusSeconds(1800).epochSecond * 1000
    val options = hoursAround(now, start = -60, end = 1800)
    val alarm = Alarm(-139, "quiet", "Quiet", "Due", raw, "nonstop")
    try {
      Alarms.update(context, AlarmUpdate(alarms = listOf(alarm), taskIds = setOf(alarm.taskId), quietHours = options))
      assertNotNull(fire(alarm.id))
      assertEquals(quietEnd, ReminderQuietHours(options).wakeTime(raw, now.toEpochMilli()))
      assertEquals(raw, Alarm.list(saved.readText()).single().at)
      assertTrue(Alarm.list(saved.readText()).single().quietDeferred)
      Alarms.ring(context, alarm)
      assertEquals(false, Alarm.list(saved.readText()).single().fired)
      assertTrue(notifications().activeNotifications.none { it.id == alarm.id })

      Alarms.act(context, alarm, "snooze")
      val deadline = Alarm.list(saved.readText()).single().at
      assertEquals(options.toString(), JSONObject(saved.readText()).getJSONObject("quietHours").toString())
      requireNotNull(fire(alarm.id)).cancel()
      Alarms.restore(context, afterBoot = true)
      assertNotNull(fire(alarm.id))
      assertEquals(quietEnd, ReminderQuietHours(options).wakeTime(deadline, now.toEpochMilli()))
      assertEquals(deadline, Alarm.list(saved.readText()).single().at)
      assertEquals(options.toString(), JSONObject(saved.readText()).getJSONObject("quietHours").toString())
      assertEquals(deadline, acknowledgeAlarmActions(context).getJSONObject(0).getLong("at") +
        15 * 60_000L)
    } finally {
      TimeZone.setDefault(original)
      Alarms.replace(context, emptyList())
      fire(alarm.id)?.cancel()
      notifications().cancel(alarm.id)
      directory.deleteRecursively()
    }
  }

  @Test
  fun disablingQuietHoursOnlyCatchesUpPreviouslyDeferredCurrentTasks() {
    check(directory.mkdir())
    val original = TimeZone.getDefault()
    TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
    val now = Instant.now()
    val raw = now.minusSeconds(30).toEpochMilli()
    val options = hoursAround(now, start = -90, end = 1800)
    val valid = Alarm(-140, "valid", "New title", "Due", raw, "once")
    val deleted = Alarm(-141, "removed", "Removed", "Due", raw, "once")
    val fresh = Alarm(-142, "fresh", "Fresh", "Due", raw, "once")
    try {
      val originalTitle = Alarm(valid.id, valid.taskId, "Old title", "Due", raw, "once")
      Alarms.update(context, AlarmUpdate(
        alarms = listOf(originalTitle, deleted),
        taskIds = setOf(valid.taskId, deleted.taskId),
        quietHours = options,
      ))
      val waiting = Alarm.list(saved.readText())
      assertEquals(2, waiting.size)
      assertTrue(waiting.all { it.quietDeferred && !it.fired })
      Alarms.update(context, AlarmUpdate(
        alarms = emptyList(),
        taskIds = setOf(valid.taskId, deleted.taskId, fresh.taskId),
        recentAlarms = listOf(valid, fresh),
      ))
      val delivered = Alarm.list(saved.readText()).single()
      assertEquals(valid.id, delivered.id)
      assertEquals(valid.title, delivered.title)
      assertTrue(delivered.fired)
      assertTrue(notifications().activeNotifications.none { it.id in setOf(deleted.id, fresh.id) })
    } finally {
      TimeZone.setDefault(original)
      Alarms.replace(context, emptyList())
      listOf(valid, deleted, fresh).forEach { alarm ->
        fire(alarm.id)?.cancel()
        notifications().cancel(alarm.id)
      }
      directory.deleteRecursively()
    }
  }

  private fun hoursAround(now: Instant, start: Long, end: Long): JSONObject {
    fun time(offset: Long): String = LocalTime.ofInstant(now.plusSeconds(offset), ZoneOffset.UTC)
      .format(DateTimeFormatter.ofPattern("HH:mm:ss"))
    return JSONObject().put("start", time(start)).put("end", time(end))
  }

  @Test
  fun recurringSnoozeRetainsItsOccurrenceAcrossRestoreAndQueue() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val occurrence = "2026-12-10T10:00:00"
    val raw = Alarm(-122, "walk", "Walk", "Due", now - 60_000L, "once").json()
      .put("occurrence", occurrence)
    val alarm = Alarm.parse(raw).inZone(TimeZone.getDefault())
    try {
      Alarms.replace(context, listOf(alarm.markFired()))
      Alarms.act(context, alarm, "snooze")
      val deadline = Alarm.list(saved.readText()).single().at
      Alarms.restore(context, afterBoot = true)
      val retry = Alarm.list(saved.readText()).single().inZone(TimeZone.getTimeZone("GMT-04:00"))
      assertEquals(deadline, retry.at)
      assertEquals(occurrence, retry.json().optString("occurrence"))
      assertEquals(occurrence, acknowledgeAlarmActions(context).getJSONObject(0).optString("occurrence"))
    } finally {
      Alarms.replace(context, emptyList())
      fire(alarm.id)?.cancel()
      directory.deleteRecursively()
    }
  }

  @Test
  fun advancingARecurringTaskDropsOnlyItsPreviousSnooze() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val old = Alarm(-123, "walk", "Walk", "Due", now - 60_000L, "once", occurrence = "2026-12-10")
    val nextId = -124
    val otherRetry = Alarm(-125, "water", "Water", "Retry", now + 900_000L, "once", snoozed = true, occurrence = "2026-12-10")
    val ids = setOf("walk", "water")
    val dates = JSONObject().put("walk", old.occurrence).put("water", "2026-12-10")
    try {
      Alarms.replace(context, listOf(old.markFired(), otherRetry))
      Alarms.act(context, old, "snooze")
      val retry = Alarm.list(saved.readText()).single { it.id == old.id }
      // A task without another alarm this week can still own an active snooze.
      Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = ids, occurrences = dates.toString()))
      assertEquals(retry.at, Alarm.list(saved.readText()).single { it.id == old.id }.at)
      val next = Alarm(nextId, "walk", "Walk", "Due", retry.at, "once", occurrence = "2026-12-11")
      dates.put("walk", next.occurrence)
      Alarms.update(context, AlarmUpdate(alarms = listOf(next, retry), taskIds = ids, occurrences = dates.toString()))
      Alarms.act(context, old, "snooze")
      val rows = Alarm.list(saved.readText())
      assertEquals(setOf(next.id, otherRetry.id), rows.map { it.id }.toSet())
      assertEquals(otherRetry.at, rows.single { it.id == otherRetry.id }.at)
      assertEquals(1, acknowledgeAlarmActions(context).length())
      assertEquals(false, Alarm.list(saved.readText()).single { it.id == nextId }.snoozed)
    } finally {
      Alarms.replace(context, emptyList())
      for (id in listOf(old.id, nextId, otherRetry.id)) fire(id)?.cancel()
      directory.deleteRecursively()
    }
  }

  @Test
  fun aQueuedCompleteDoesNotRemoveTheNextRecurringAlarm() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val old = Alarm(-126, "walk", "Walk", "Due", now - 60_000L, "once", occurrence = "2026-12-10")
    val next = Alarm(-127, "walk", "Walk", "Due", now + 900_000L, "once", occurrence = "2026-12-11")
    val dates = JSONObject().put(next.taskId, next.occurrence)
    try {
      Alarms.replace(context, listOf(old.markFired()))
      Alarms.act(context, old, "complete")
      Alarms.update(context, AlarmUpdate(
        alarms = listOf(next),
        taskIds = setOf(next.taskId),
        occurrences = dates.toString(),
      ))
      Alarms.restore(context, afterBoot = true)
      val savedNext = Alarm.list(saved.readText()).single()
      assertEquals(next.id, savedNext.id)
      assertEquals(next.at, savedNext.at)
      assertNotNull(fire(next.id))

      // Pressing a notification button after the replacement must not enqueue it again.
      Alarms.act(context, old, "complete")
      val queued = acknowledgeAlarmActions(context)
      assertEquals(1, queued.length())
      assertEquals(old.occurrence, queued.getJSONObject(0).getString("occurrence"))
      Alarms.act(context, savedNext, "complete")
      assertEquals(next.occurrence, acknowledgeAlarmActions(context).getJSONObject(0).getString("occurrence"))
    } finally {
      Alarms.replace(context, emptyList())
      fire(old.id)?.cancel()
      fire(next.id)?.cancel()
      directory.deleteRecursively()
    }
  }

  @Test
  fun aQueuedOldCompleteDoesNotDiscardAQuietDeferredOccurrence() {
    check(directory.mkdir())
    val original = TimeZone.getDefault()
    TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
    val now = Instant.now()
    val old = Alarm(-151, "walk", "Walk", "Due", now.minusSeconds(120).toEpochMilli(),
      "once", occurrence = "2026-12-10")
    val next = Alarm(-152, old.taskId, old.title, "Due", now.minusSeconds(30).toEpochMilli(),
      "once", occurrence = "2026-12-11")
    val options = hoursAround(now, start = -60, end = 1800)
    val dates = JSONObject().put(next.taskId, next.occurrence).toString()
    val tasks = setOf(next.taskId)
    try {
      Alarms.replace(context, listOf(old.markFired()))
      Alarms.act(context, old, "complete")
      Alarms.update(context, AlarmUpdate(alarms = listOf(next), taskIds = tasks, occurrences = dates, quietHours = options))
      Alarms.update(context, AlarmUpdate(
        alarms = emptyList(),
        taskIds = tasks,
        occurrences = dates,
        quietHours = options,
        recentAlarms = listOf(next),
      ))

      val deferred = Alarm.list(saved.readText()).single()
      assertEquals(next.id, deferred.id)
      assertEquals(next.at, deferred.at)
      assertTrue(deferred.quietDeferred && !deferred.fired)
      assertNotNull(fire(next.id))
      assertEquals(old.occurrence, acknowledgeAlarmActions(context).getJSONObject(0).getString("occurrence"))
    } finally {
      TimeZone.setDefault(original)
      Alarms.replace(context, emptyList())
      listOf(old, next).forEach { fire(it.id)?.cancel() }
      directory.deleteRecursively()
    }
  }

  @Test
  fun reminderRefreshKeepsNativeDeadlineAndAdoptsOneWebSnooze() {
    check(directory.mkdir())
    val now = System.currentTimeMillis()
    val native = Alarm(-103, "walk", "Walk", "Due", now - 60_000L, "once")
    val duplicate = Alarm(-104, "walk", "Walk", "Snoozed reminder", now + 1_200_000L, "once", snoozed = true)
    val web = Alarm(-105, "water", "Water", "Snoozed reminder", now + 900_000L, "once", snoozed = true)
    val ordinary = Alarm(-106, "water", "Water", "Due", now + 300_000L, "once")
    val file = File(directory, "alarms.json")
    try {
      Alarms.replace(context, listOf(native))
      Alarms.act(context, native, "snooze")
      val deadline = Alarm.list(file.readText()).single().at
      repeat(2) {
        Alarms.update(context, AlarmUpdate(alarms = listOf(duplicate, web, ordinary), taskIds = setOf("walk", "water")))
        val saved = Alarm.list(file.readText())
        assertEquals(2, saved.size)
        assertEquals(deadline, saved.single { it.taskId == "walk" }.at)
        assertEquals(web.at, saved.single { it.taskId == "water" }.at)
        assertNotNull(fire(native.id))
        assertNotNull(fire(web.id))
        assertNull(fire(duplicate.id))
        assertNull(fire(ordinary.id))
      }
      assertEquals(1, acknowledgeAlarmActions(context).length())
    } finally {
      Alarms.replace(context, emptyList())
      fire(native.id)?.cancel()
      fire(web.id)?.cancel()
      directory.deleteRecursively()
    }
  }
}
