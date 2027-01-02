package app.taskies

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContextWrapper
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.time.Instant
import java.time.LocalDateTime
import java.util.TimeZone
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class IntervalRemindersTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val directory = File(app.cacheDir, "intervals-${UUID.randomUUID()}")
  private val saved = File(directory, "alarms.json")
  private val context = object : ContextWrapper(app) {
    override fun getFilesDir(): File = directory
  }
  private val now = ReminderQuietHours().localDateTime(System.currentTimeMillis())
  private val latest = now.minusSeconds(10)
  private val anchor = latest.minusMinutes(8)

  @Before
  fun createFixture() {
    check(directory.mkdir())
  }

  @After
  fun removeFixture() {
    try {
      val notifications = context.getSystemService(NotificationManager::class.java)
      if (saved.exists()) Alarm.list(saved.readText()).forEach { notifications.cancel(it.id) }
      Alarms.replace(context, emptyList())
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun compactWakeKeepsAllOrdinarySlotsAndSkipsMissedTicks() {
    val ordinary = (1..50).map { offset ->
      Alarm(-500 - offset, "ordinary-$offset", "Ordinary", "Due",
        System.currentTimeMillis() + 3_600_000L + offset * 1000, "once")
    }
    Alarms.update(context, AlarmUpdate(
      alarms = ordinary,
      taskIds = ordinary.map { it.taskId }.toSet() + TASK,
      intervals = JSONArray().put(rule()).toString(),
    ))
    assertEquals(50, Alarm.list(saved.readText()).count { !it.fired })
    assertEquals(1, intervalRows().length())
    assertNotNull(wake())
    ageCursor()

    Alarms.ringIntervals(context)
    val advanced = saved.readText()
    val delivered = Alarm.list(advanced).single { it.intervalTick }
    assertTrue(delivered.fired)
    assertEquals(ReminderQuietHours().epoch(latest), delivered.at)
    assertEquals(latest, LocalDateTime.parse(intervalRows().getJSONObject(0).getString("cursor")))
    assertEquals(50, Alarm.list(advanced).count { !it.fired && !it.intervalTick })
    Alarms.ringIntervals(context)
    assertEquals(advanced, saved.readText())
    assertNotNull(wake())
  }

  @Test
  fun quietHoursKeepTheNominalCursorUntilDelivery() {
    val quiet = JSONObject().put("start", now.minusMinutes(1).toLocalTime().toString())
      .put("end", now.plusMinutes(5).toLocalTime().toString())
    Alarms.update(context, AlarmUpdate(
      alarms = emptyList(),
      taskIds = setOf(TASK),
      quietHours = quiet,
      intervals = JSONArray().put(rule()).toString(),
    ))
    ageCursor()
    val before = saved.readText()

    Alarms.ringIntervals(context)
    assertEquals(before, saved.readText())
    assertTrue(Alarm.list(saved.readText()).isEmpty())
    assertNotNull(wake())
  }

  @Test
  fun nativeSnoozeHoldsTheCadenceAndCompleteSurvivesQueueDrain() {
    Alarms.update(context, AlarmUpdate(
      alarms = emptyList(),
      taskIds = setOf(TASK),
      intervals = JSONArray().put(rule()).toString(),
    ))
    ageCursor()
    Alarms.ringIntervals(context)
    val ring = Alarm.list(saved.readText()).single()
    val beforeSnooze = System.currentTimeMillis()
    Alarms.act(context, ring, "snooze")
    val retry = Alarm.list(saved.readText()).single()
    assertTrue(retry.snoozed && !retry.fired)
    assertTrue(retry.at in beforeSnooze + Alarms.SNOOZE_MINUTES * 60_000L..
      System.currentTimeMillis() + Alarms.SNOOZE_MINUTES * 60_000L)
    assertEquals("snooze", acknowledgeAlarmActions(context).getJSONObject(0).getString("action"))
    assertNull(wake())

    Alarms.act(context, ring, "complete")
    assertEquals("complete", acknowledgeAlarmActions(context).getJSONObject(0).getString("action"))
    Alarms.update(context, AlarmUpdate(
      alarms = emptyList(),
      taskIds = setOf(TASK),
      intervals = JSONArray().put(rule()).toString(),
    ))
    assertTrue(intervalRows().getJSONObject(0).getBoolean("completed"))
    assertEquals(retry.at, Alarm.list(saved.readText()).single().at)
    assertNull(wake())

    // A successful Complete removes the scope, including the paused native retry.
    Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = emptySet(), occurrences = "{}"))
    assertTrue(Alarm.list(saved.readText()).isEmpty())
    Alarms.update(context, AlarmUpdate(
      alarms = emptyList(),
      taskIds = setOf(TASK),
      occurrences = "{}",
      intervals = JSONArray().put(rule()).toString(),
    ))
    assertNotNull(wake())
  }

  @Test
  fun rejectedCompleteRearmsTheSameCadenceAfterQueueDrain() {
    val payload = JSONArray().put(rule()).toString()
    fun refresh() = Alarms.update(context, AlarmUpdate(
        alarms = emptyList(),
        taskIds = setOf(TASK),
        occurrences = "{}",
        intervals = payload,
      ))
    refresh()
    ageCursor()
    Alarms.ringIntervals(context)
    val before = intervalRows().getJSONObject(0).getString("cursor")
    val delivered = Alarm.list(saved.readText()).single()

    Alarms.act(context, delivered, "complete")
    refresh()
    assertNull(wake())
    assertEquals("complete", acknowledgeAlarmActions(context).getJSONObject(0).getString("action"))
    Alarms.restore(context)
    assertNull(wake())

    // The full workspace refresh still contains this occurrence, as after an open subtask rejects Complete.
    refresh()
    assertNotNull(wake())
    assertFalse(intervalRows().getJSONObject(0).optBoolean("completed"))
    assertEquals(before, intervalRows().getJSONObject(0).getString("cursor"))
    assertEquals(delivered.at, Alarm.list(saved.readText()).single().at)
    Alarms.ringIntervals(context)
    assertEquals(before, intervalRows().getJSONObject(0).getString("cursor"))
    assertEquals(0, acknowledgeAlarmActions(context).length())
  }

  @Test
  fun queueDrainKeepsCompleteIfTheProcessStoppedBeforeSaving() {
    val payload = JSONArray().put(rule()).toString()
    Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = setOf(TASK), intervals = payload))
    File(directory, "alarm-actions.json").writeText(JSONArray().put(
      JSONObject().put("taskId", TASK).put("action", "complete").put("at", System.currentTimeMillis()),
    ).toString())

    assertEquals("complete", acknowledgeAlarmActions(context).getJSONObject(0).getString("action"))
    Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = setOf(TASK), intervals = payload))

    assertTrue(intervalRows().getJSONObject(0).getBoolean("completed"))
    assertNull(wake())
  }

  @Test
  fun replacedOccurrenceIgnoresCompleteFromOldIntervalNotification() {
    val previous = "2026-01-01"
    val current = "2026-01-02"
    fun update(occurrence: String) {
      Alarms.update(context, AlarmUpdate(
        alarms = emptyList(),
        taskIds = setOf(TASK),
        occurrences = JSONObject().put(TASK, occurrence).toString(),
        intervals = JSONArray().put(rule().put("occurrence", occurrence)).toString(),
      ))
    }
    update(previous)
    ageCursor()
    Alarms.ringIntervals(context)
    val old = Alarm.list(saved.readText()).single()
    update(current)
    Alarms.act(context, old, "complete")
    assertEquals(0, acknowledgeAlarmActions(context).length())
    assertEquals(current, intervalRows().getJSONObject(0).getString("occurrence"))
    assertNotNull(wake())
  }

  @Test
  fun ordinaryReminderWinsACoincidentIntervalTick() {
    Alarms.update(context, AlarmUpdate(
      alarms = emptyList(),
      taskIds = setOf(TASK),
      intervals = JSONArray().put(rule()).toString(),
    ))
    ageCursor()
    val fixed = Alarm(-561, TASK, "Fixed reminder", "Scheduled reminder", ReminderQuietHours().epoch(latest), "once")
    val state = JSONObject(saved.readText())
    state.getJSONArray("alarms").put(fixed.json())
    saved.writeText(state.toString())

    Alarms.ringIntervals(context)

    val delivered = Alarm.list(saved.readText()).single()
    assertEquals(fixed.id, delivered.id)
    assertTrue(delivered.fired)
    assertEquals(latest, LocalDateTime.parse(intervalRows().getJSONObject(0).getString("cursor")))
  }

  @Test
  fun nextTickInRepeatedHourDoesNotArmAnImmediateWake() {
    val quiet = ReminderQuietHours(zone = TimeZone.getTimeZone("America/New_York"))
    val secondFold = Instant.parse("2026-11-01T06:10:00Z").toEpochMilli()
    val nominal = LocalDateTime.parse("2026-11-01T01:20:00")
    assertTrue(quiet.epoch(nominal) < secondFold)

    assertEquals(Instant.parse("2026-11-01T06:20:00Z").toEpochMilli(), quiet.wakeTime(nominal, secondFold))
  }

  @Test
  fun activeFixedRingKeepsItsTaskOccurrenceIdentity() {
    val fixed = Alarm(120, TASK, "Fixed reminder", "Due", 42, "fiveTimes", occurrence = "first")
    val notification = Notification().apply { `when` = fixed.at }
    fixed.markSounding(notification)
    val nextTick = Alarm(-120, TASK, "Interval", "Every minute", 82, "fiveTimes", occurrence = "first")
    val nextOccurrence = Alarm(-120, TASK, "Interval", "Every minute", 82, "fiveTimes", occurrence = "second")
    val otherTask = Alarm(-120, "other-task", "Interval", "Every minute", 82, "fiveTimes", occurrence = "first")

    assertTrue(nextTick.matchesSounding(notification))
    assertFalse(nextOccurrence.matchesSounding(notification))
    assertFalse(otherTask.matchesSounding(notification))
    notification.flags = notification.flags and Notification.FLAG_INSISTENT.inv()
    assertFalse(nextTick.matchesSounding(notification))
  }

  private fun rule(): JSONObject = JSONObject().put("taskId", TASK).put("at", anchor.toString())
    .put("minutes", 1).put("title", "Interval reminder").put("body", "Every minute").put("mode", "once")

  private fun intervalRows(): JSONArray = JSONObject(saved.readText()).getJSONArray("intervals")

  private fun ageCursor() {
    // Emulate a device that armed the cadence before Android woke it several ticks later.
    val state = JSONObject(saved.readText())
    state.getJSONArray("intervals").getJSONObject(0).put("cursor", anchor.minusSeconds(1).toString())
    saved.writeText(state.toString())
  }

  private fun wake(): PendingIntent? = PendingIntent.getBroadcast(
    context, 0, Intent(context, AlarmReceiver::class.java).setAction(Alarms.INTERVAL_WAKE),
    PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
  )

  private companion object {
    const val TASK = "interval-task"
  }
}
