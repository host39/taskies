package app.taskies

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

internal fun acknowledgeAlarmActions(context: Context): JSONArray {
  val pending = Alarms.pending(context)
  Alarms.acknowledge(context, (0 until pending.length()).map {
    pending.getJSONObject(it).getString("id")
  }.toSet())
  return pending
}

@RunWith(AndroidJUnit4::class)
class ActionQueueTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val directory = File(app.cacheDir, "android-actions-${UUID.randomUUID()}")

  private fun context(): Context = object : ContextWrapper(app) {
    override fun getFilesDir(): File = directory
  }

  @Before
  fun createFixture() {
    check(directory.mkdir())
  }

  @After
  fun removeFixture() {
    directory.deleteRecursively()
  }

  @Test
  fun readingTicksKeepsTheExactOccurrencesUntilTheirOwnAcknowledgements() {
    WidgetData.queue(context(), "task", "2026-12-10T09:00:15")
    val first = WidgetData.pendingActions(context()).getJSONObject(0)
    val firstId = first.getString("id")
    assertEquals("2026-12-10T09:00:15", first.getString("occurrence"))
    assertEquals(firstId, WidgetData.pendingActions(context()).getJSONObject(0).getString("id"))

    WidgetData.queue(context(), "task", "2026-12-11T09:00:15")
    WidgetData.acknowledgePending(context(), listOf(firstId))
    val remaining = WidgetData.pendingActions(context())
    assertEquals(1, remaining.length())
    assertEquals("2026-12-11T09:00:15", remaining.getJSONObject(0).getString("occurrence"))
    assertNotEquals(firstId, remaining.getJSONObject(0).getString("id"))
  }

  @Test
  fun capturedTextAndIdentityRemainAfterReopeningTheQueue() {
    WidgetData.capture(context(), "First capture", 1L)
    WidgetData.capture(context(), "Second capture", 2L)
    val firstRead = WidgetData.captured(context())
    assertEquals(2, firstRead.length())
    assertEquals(firstRead.toString(), WidgetData.captured(context()).toString())

    val second = firstRead.getJSONObject(1)
    WidgetData.acknowledgeCaptured(context(), listOf(second.getString("id")))
    val remaining = WidgetData.captured(context())
    assertEquals(1, remaining.length())
    assertEquals(firstRead.getJSONObject(0).toString(), remaining.getJSONObject(0).toString())
  }
}
