package app.taskies

import android.app.PendingIntent
import android.content.ContextWrapper
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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

      val actions = Alarms.take(context)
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
}
