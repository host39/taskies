package app.taskies

import android.os.Process
import android.view.KeyEvent
import android.widget.EditText
import android.widget.FrameLayout
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CaptureRestartTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val checkpoint = File(app.cacheDir, "capture-before-restart.json")

  @Test
  fun captureTask() {
    val title = "Leave this task for the next launch"
    val count = WidgetData.captured(app).length()
    ActivityScenario.launch<CaptureActivity>(WidgetData.capture(app)).use { activity ->
      activity.onActivity { view ->
        val content = view.findViewById<FrameLayout>(android.R.id.content)
        val field = (content.getChildAt(0) as FrameLayout).getChildAt(0) as EditText
        field.setText(title)
        field.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
        field.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
      }
    }

    val queued = WidgetData.captured(app)
    assertEquals(count + 1, queued.length())
    val entry = queued.getJSONObject(count)
    assertEquals(title, entry.getString("text"))
    assertTrue(entry.getString("id").isNotBlank())
    checkpoint.writeText(JSONObject().put("pid", Process.myPid()).put("entry", entry).toString())
  }

  @Test
  fun restoreCapture() {
    val before = JSONObject(checkpoint.readText())
    assertNotEquals(before.getInt("pid"), Process.myPid())
    val entry = WidgetData.captured(app).getJSONObject(0)
    assertEquals(before.getJSONObject("entry").toString(), entry.toString())
    WidgetData.acknowledgeCaptured(app, listOf(entry.getString("id")))
    assertEquals(0, WidgetData.captured(app).length())
  }
}
