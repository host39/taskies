package app.taskies

import androidx.test.ext.junit.runners.AndroidJUnit4
import java.time.Instant
import java.time.LocalDateTime
import java.util.TimeZone
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SnoozeDeadlineTest {
  private val zone = TimeZone.getTimeZone("America/New_York")

  @Test
  fun durationIsElapsedAcrossTheSpringClockChange() {
    val now = epoch("2026-03-08T06:45:00.938Z")
    assertEquals(now + 3_600_000L, SnoozeDeadline.resolve(SnoozeOption.ONE_HOUR, null, now, null, zone))
  }

  @Test
  fun customTimeRejectsTheSpringGap() {
    val now = epoch("2026-03-08T06:45:00Z")
    val missing = LocalDateTime.parse("2026-03-08T02:30:00")
    assertNull(SnoozeDeadline.resolve(SnoozeOption.CUSTOM, missing, now, null, zone))
  }

  @Test
  fun overlapUsesFirstOffsetAndRejectsAnAlreadyPassedFirstOffset() {
    val local = LocalDateTime.parse("2026-11-01T01:30:00")
    val first = epoch("2026-11-01T05:30:00Z")
    val now = epoch("2026-11-01T04:50:00Z")
    assertEquals(first, SnoozeDeadline.resolve(SnoozeOption.CUSTOM, local, now, null, zone))
    val secondFold = epoch("2026-11-01T06:10:00Z")
    assertNull(SnoozeDeadline.resolve(SnoozeOption.CUSTOM, local, secondFold, null, zone))
  }

  @Test
  fun tomorrowUsesTheAllDayReminderTimeInTheDevicesZone() {
    val now = epoch("2026-03-07T18:00:00Z")
    val deadline = epoch("2026-03-08T20:20:00Z")
    assertEquals(deadline, SnoozeDeadline.resolve(SnoozeOption.TOMORROW, null, now, "16:20:00", zone))
    assertEquals(epoch("2026-03-08T13:00:00Z"),
      SnoozeDeadline.resolve(SnoozeOption.TOMORROW, null, now, null, zone))
  }

  @Test
  fun alreadyElapsedTargetIsNotAccepted() {
    val now = epoch("2026-03-08T06:45:02Z")
    val target = JSONObject().put("kind", "local").put("at", "2026-03-08T01:45:01")
    assertNull(SnoozeDeadline.resolveTarget(target, now, zone))
  }

  private fun epoch(value: String): Long = Instant.parse(value).toEpochMilli()
}
