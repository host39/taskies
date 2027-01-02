package app.taskies

import android.view.KeyEvent
import android.widget.EditText
import android.widget.FrameLayout
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.zip.ZipFile
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CaptureBackupTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext

  @Test
  fun finishedCaptureActivityLeavesItsTextForTheNextLaunch() {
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
    ActivityScenario.launch<CaptureActivity>(WidgetData.capture(app)).use { activity ->
      activity.onActivity {
        assertEquals(entry.toString(), WidgetData.captured(app).getJSONObject(count).toString())
      }
    }
    WidgetData.acknowledgeCaptured(app, listOf(entry.getString("id")))
  }

  @Test
  fun deletingTheSelectedWidgetListFallsBackToToday() {
    val widget = 11
    val today = """{"id":"today","name":"Today","route":"/today","tasks":[]}"""
    val project = """{"id":"project","name":"Project","route":"/projects/project","tasks":[]}"""
    WidgetData.setListId(app, widget, "project")
    WidgetData.publish(app, """{"lists":[$today,$project]}""")
    assertEquals("/projects/project", WidgetData.displayedList(app, widget)?.route)
    WidgetData.publish(app, """{"lists":[$today]}""")
    assertEquals("/today", WidgetData.displayedList(app, widget)?.route)
    WidgetData.forget(app, intArrayOf(widget))
  }

  @Test
  fun backupWorkerWritesADueArchiveAndDoesNotRunBeforeTheNextSlot() {
    val schedule = File(app.dataDir, "app-backups.json")
    val backups = File(app.dataDir, "backups")
    val device = "1234567890abcdef1234567890abcdef"
    val manager = WorkManager.getInstance(app)
    val now = System.currentTimeMillis()
    val due = now - 1000
    schedule.writeText(
      """{"settings":{"schedule":"daily","keep":2,"attachments":false,"encrypt":false},
        "status":{"nextAt":$due},"deviceId":"$device"}""",
    )
    try {
      runWorker(manager)
      val status = JSONObject(schedule.readText()).getJSONObject("status")
      val recorded = status.getLong("lastAt")
      assertTrue(recorded >= now)
      assertTrue(status.getLong("nextAt") > recorded)
      val archive = File(backups, "taskies-backup-$recorded-$device.zip")
      ZipFile(archive).use { assertNotNull(it.getEntry("manifest.json")) }

      runWorker(manager)
      assertEquals(recorded, JSONObject(schedule.readText()).getJSONObject("status").getLong("lastAt"))
      assertEquals(listOf(archive.name), backups.list().orEmpty().filter { it.contains(device) })
    } finally {
      schedule.delete()
      backups.listFiles()?.filter { it.name.contains(device) }?.forEach { it.delete() }
    }
  }

  private fun runWorker(manager: WorkManager) {
    val request = OneTimeWorkRequestBuilder<BackupWorker>().build()
    manager.enqueue(request).result.get(10, TimeUnit.SECONDS)
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
    while (System.nanoTime() < deadline) {
      val state = manager.getWorkInfoById(request.id).get(5, TimeUnit.SECONDS)?.state
      if (state?.isFinished == true) {
        assertEquals(WorkInfo.State.SUCCEEDED, state)
        return
      }
      Thread.sleep(100)
    }
    error("Backup work did not finish")
  }
}
