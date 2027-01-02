package app.taskies

import android.app.NotificationManager
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.time.LocalDateTime
import java.util.TimeZone
import java.util.UUID
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SnoozeStorageTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val directory = File(app.cacheDir, "snooze-${UUID.randomUUID()}")
  private val saved = File(directory, "alarms.json")
  private val actions = File(directory, "alarm-actions.json")
  private val context = object : ContextWrapper(app) {
    override fun getFilesDir(): File = directory
  }
  private val now = System.currentTimeMillis()
  private val ring = Alarm(-701, "snooze-fixture", "Water plants", "Due", now - 60_000L, "once",
    occurrence = "2026-12-10")

  @Before
  fun createFixture() {
    check(directory.mkdir())
  }

  @After
  fun removeFixture() {
    try {
      Alarms.replace(context, emptyList())
      context.getSystemService(NotificationManager::class.java).cancel(ring.id)
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun receiptSurvivesAStopAfterSavingTheRetry() {
    Alarms.replace(context, listOf(ring.markFired()))
    assertEquals(SnoozeResult.SCHEDULED, Alarms.snooze(context, ring, SnoozeOption.ONE_HOUR))
    val retry = rows().single()
    val pressed = requireNotNull(retry.snoozePressedAt)
    assertEquals(pressed + 3_600_000L, retry.at)

    // Simulate losing the queue mirror after the timer and its receipt were committed together.
    assertTrue(actions.delete())
    val receipt = Alarms.pending(context).getJSONObject(0)
    assertEquals("snooze", receipt.getString("action"))
    assertEquals(ring.occurrence, receipt.getString("occurrence"))
    assertEquals(pressed, receipt.getLong("at"))
    assertEquals(retry.at, receipt.getLong("deadline"))
    assertEquals(receipt.getString("id"), Alarms.pending(context).getJSONObject(0).getString("id"))
    Alarms.acknowledge(context, setOf(receipt.getString("id")))
    assertEquals(0, Alarms.pending(context).length())
    assertEquals(retry.at, rows().single().at)
  }

  @Test
  fun snoozeBeyondOneWeekSurvivesRefreshAndZoneChange() {
    val clock = ReminderQuietHours()
    val local = clock.localDateTime(now).plusDays(10)
    val expected = clock.epoch(local)
    Alarms.replace(context, listOf(ring.markFired()))
    assertEquals(SnoozeResult.SCHEDULED, Alarms.snooze(context, ring, SnoozeOption.CUSTOM, local))
    acknowledgeAlarmActions(context)
    Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = setOf(ring.taskId)))
    Alarms.restore(context, afterBoot = true)

    val retry = rows().single().inZone(TimeZone.getTimeZone("GMT-04:00"))
    assertTrue(retry.snoozed)
    assertFalse(retry.fired)
    assertEquals(expected, retry.at)
  }

  @Test
  fun expiredNativeRetryIsClaimedByRefresh() {
    val original = now - 37_000L
    val retry = ring.snoozeAt(original, original - 3_600_000)
    Alarms.replace(context, listOf(retry))
    assertFalse(rows().single().fired)
    Alarms.update(context, AlarmUpdate(alarms = emptyList(), taskIds = setOf(ring.taskId)))

    val fired = rows().single()
    assertTrue(fired.fired)
    assertEquals(original, fired.at)
    assertEquals(original, acknowledgeAlarmActions(context).getJSONObject(0).getLong("deadline"))
  }

  @Test
  fun staleNoticeAndInvalidChoiceLeaveOriginalStateUntouched() {
    val newer = Alarm(ring.id, ring.taskId, ring.title, ring.body, ring.at + 15_000L, ring.mode,
      occurrence = ring.occurrence)
    Alarms.replace(context, listOf(newer.markFired()))
    val before = saved.readText()

    assertEquals(SnoozeResult.STALE, Alarms.snooze(context, ring, SnoozeOption.ONE_HOUR))
    val past = LocalDateTime.now().minusMinutes(1)
    assertEquals(SnoozeResult.INVALID_TIME, Alarms.snooze(context, newer, SnoozeOption.CUSTOM, past))
    assertEquals(before, saved.readText())
    assertFalse(actions.exists())
  }

  @Test
  fun knownOneOffRetryDoesNotSuppressANewRecurringReminderAfterDrain() {
    val oneOff = Alarm(ring.id, ring.taskId, ring.title, ring.body, ring.at, ring.mode)
    Alarms.replace(context, listOf(oneOff.markFired()))
    assertEquals(SnoozeResult.SCHEDULED, Alarms.snooze(context, oneOff, SnoozeOption.ONE_HOUR))
    val deadline = acknowledgeAlarmActions(context).getJSONObject(0).getLong("deadline")
    val durable = rows().single()
    assertNull(durable.snoozePressedAt)

    val next = Alarm(-702, ring.taskId, ring.title, ring.body, now + 30 * 60_000L, ring.mode,
      occurrence = "2026-12-11")
    Alarms.update(context, AlarmUpdate(alarms = listOf(next), taskIds = setOf(ring.taskId)))
    assertEquals(deadline, rows().single().at)
    assertTrue(rows().single().snoozed)

    val occurrence = JSONObject().put(next.taskId, next.occurrence).toString()
    val staleWireRetry = Alarm(-703, ring.taskId, ring.title, ring.body, deadline, ring.mode,
      snoozed = true)
    Alarms.update(context, AlarmUpdate(
      alarms = listOf(next, staleWireRetry),
      taskIds = setOf(ring.taskId),
      occurrences = occurrence,
    ))

    assertEquals(next.occurrence, rows().single().occurrence)
    assertEquals(next.at, rows().single().at)
    assertFalse(rows().single().snoozed)
    assertEquals(0, acknowledgeAlarmActions(context).length())
  }

  @Test
  fun removingAStaleRecurringRetryPreservesItsUndeliveredReceipt() {
    Alarms.replace(context, listOf(ring.markFired()))
    assertEquals(SnoozeResult.SCHEDULED, Alarms.snooze(context, ring, SnoozeOption.ONE_HOUR))
    val retry = rows().single()
    assertTrue(actions.delete())
    val next = Alarm(-702, ring.taskId, ring.title, ring.body, now + 30 * 60_000L, ring.mode)
    Alarms.update(context, AlarmUpdate(alarms = listOf(next), taskIds = setOf(ring.taskId), occurrences = "{}"))

    assertEquals(next.at, rows().single().at)
    assertFalse(rows().single().snoozed)
    val queue = acknowledgeAlarmActions(context)
    assertEquals(1, queue.length())
    val receipt = queue.getJSONObject(0)
    assertEquals(ring.occurrence, receipt.getString("occurrence"))
    assertEquals(retry.snoozePressedAt, receipt.getLong("at"))
    assertEquals(retry.at, receipt.getLong("deadline"))
  }

  private fun rows(): List<Alarm> = Alarm.list(saved.readText())
}
