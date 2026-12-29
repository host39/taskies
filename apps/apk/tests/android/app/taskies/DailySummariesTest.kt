package app.taskies

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContextWrapper
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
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
class DailySummariesTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val directory = File(app.cacheDir, "summary-${UUID.randomUUID()}")
  private val saved = File(directory, "daily-summary.json")
  private val context = object : ContextWrapper(app) {
    override fun getFilesDir(): File = directory
  }

  @Before
  fun createFixture() {
    check(directory.mkdir())
  }

  @After
  fun removeFixture() {
    try {
      DailySummaries.update(context, null, null)
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun scheduleKeepsOnlyClockStateAndCancelsOnDisable() {
    val later = LocalDateTime.now().truncatedTo(ChronoUnit.SECONDS).plusMinutes(20)
    val title = "A task title the next worker must reload"
    DailySummaries.update(context, payload(later, title), null)
    val stored = saved.readText()
    assertEquals(later.toLocalDate().toString(), JSONObject(stored).getString("pendingDay"))
    assertFalse(stored.contains(title))
    assertNotNull(wakeIntent())
    DailySummaries.update(context, null, null)
    assertFalse(JSONObject(saved.readText()).has("time"))
    assertNull(wakeIntent())
  }

  @Test
  fun dueWakeWaitsForFreshPayloadAndEmptySummaryAdvances() {
    val due = LocalDateTime.now().truncatedTo(ChronoUnit.SECONDS)
    seed(due)
    val before = activeSummaries()
    assertTrue(DailySummaries.wake(context))
    assertEquals(before, activeSummaries())
    assertEquals(due.toLocalDate().toString(), JSONObject(saved.readText()).getString("pendingDay"))

    DailySummaries.update(context, payload(due, ""), null)
    val refreshed = JSONObject(saved.readText())
    assertEquals(due.toLocalDate().plusDays(1).toString(), refreshed.getString("pendingDay"))
    assertFalse(refreshed.has("lastDelivered"))
    assertEquals(before, activeSummaries())
    assertFalse(DailySummaries.wake(context))
  }

  @Test
  fun wakeHonorsQuietHoursAndNeverReplaysAnExpiredDay() {
    val now = LocalDateTime.now().truncatedTo(ChronoUnit.SECONDS)
    val quiet = JSONObject().put("start", now.minusMinutes(1).format(CLOCK))
      .put("end", now.plusMinutes(5).format(CLOCK))
    seed(now, quiet = quiet)
    assertFalse(DailySummaries.wake(context))
    assertEquals(now.toLocalDate().toString(), JSONObject(saved.readText()).getString("pendingDay"))

    seed(now.minusDays(2))
    val before = activeSummaries()
    DailySummaries.restore(context)
    assertEquals(now.toLocalDate().toString(), JSONObject(saved.readText()).getString("pendingDay"))
    assertTrue(DailySummaries.wake(context))
    assertEquals(before, activeSummaries())
  }

  @Test
  fun deliveredDaySurvivesDisableAndReenable() {
    val today = LocalDateTime.now().truncatedTo(ChronoUnit.SECONDS)
    seed(today, last = today)
    DailySummaries.update(context, null, null)
    assertEquals(today.toLocalDate().toString(), JSONObject(saved.readText()).getString("lastDelivered"))
    val before = activeSummaries()
    DailySummaries.update(context, payload(today, "Another summary for a day already delivered"), null)
    val restored = JSONObject(saved.readText())
    assertEquals(today.toLocalDate().plusDays(1).toString(), restored.getString("pendingDay"))
    assertEquals(today.toLocalDate().toString(), restored.getString("lastDelivered"))
    assertEquals(before, activeSummaries())
  }

  @Test
  fun lateEnableAwaitsTodaysFreshResult() {
    val now = LocalDateTime.now().truncatedTo(ChronoUnit.SECONDS)
    val input = JSONObject().put("time", now.toLocalTime().toString()).put("days", JSONArray())
    DailySummaries.update(context, input.toString(), null)
    assertEquals(now.toLocalDate().toString(), JSONObject(saved.readText()).getString("pendingDay"))
    assertTrue(DailySummaries.wake(context))
  }

  private fun payload(at: LocalDateTime, body: String): String {
    val days = JSONArray()
    for (offset in -1L..1L) {
      val local = at.plusDays(offset)
      days.put(JSONObject().put("day", local.toLocalDate().toString())
        .put("localAt", local.toString()).put("body", if (offset == 0L) body else ""))
    }
    return JSONObject().put("time", at.toLocalTime().toString()).put("days", days).toString()
  }

  private fun seed(at: LocalDateTime, quiet: JSONObject? = null, last: LocalDateTime? = null) {
    saved.writeText(JSONObject().put("time", at.toLocalTime().toString())
      .put("pendingDay", at.toLocalDate().toString())
      .put("quietHours", quiet)
      .put("lastDelivered", last?.toLocalDate()?.toString()).toString())
  }

  private fun wakeIntent(): PendingIntent? = PendingIntent.getBroadcast(
    context, 0, Intent(context, AlarmReceiver::class.java).setAction(DailySummaries.WAKE),
    PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
  )

  private fun activeSummaries(): List<Long> = context.getSystemService(NotificationManager::class.java)
    .activeNotifications.filter { it.tag == "daily-summary" }.map { it.postTime }

  private companion object {
    val CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss")
  }
}
