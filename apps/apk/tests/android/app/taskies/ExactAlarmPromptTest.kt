package app.taskies

import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.time.LocalDate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Runs separately so granting permissions and opening MainActivity do not affect other tests. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 35)
class ExactAlarmPromptTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val reminders = "document.querySelector('dialog[open][aria-label=\"Reminders\"]')"

  @Test
  fun firstReminderOpensExactAlarmSettingsWithNotificationsAlreadyGranted() {
    assertEquals(PackageManager.PERMISSION_GRANTED, context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
    assertTrue(context.getSystemService(NotificationManager::class.java).areNotificationsEnabled())
    assertFalse("Exact alarms must be unavailable before adding the first reminder", Alarms.exact(context))
    seedTask()

    // The standalone launcher uninstalls the app after instrumentation reports its result.
    // Keep the Tauri activity alive until AndroidJUnitRunner finishes reporting.
    instrumentation.startActivitySync(WidgetData.open(context, "/inbox?task=$TASK_ID"))
    tap("""
      Array.from(document.querySelectorAll('dialog.task-sheet[open] button.sheet-row')).find(row =>
        row.querySelector('.sheet-label')?.textContent === 'Reminders')
    """, "open task reminders")
    until("fresh reminder permissions") {
      evaluate("Boolean($reminders) && localStorage.getItem('taskies.reminders.exactAsked') === null && " +
        "localStorage.getItem('taskies.reminders.asked') === null") == "true"
    }
    tap(switchRow("When due"), "add the first reminder")
    until("Android opens the exact-alarm settings for the first reminder") { exactSettingsVisible() }

    // Leave access off and return as a person would, so the app can still explain the missing access.
    executeShell("input keyevent KEYCODE_BACK")
    until("checked reminder and exact-alarm hint after returning") {
      evaluate("""
        (${switchRow("When due")})?.control?.checked === true &&
          ($reminders).textContent.includes('Alarms and reminders is off') &&
          localStorage.getItem('taskies.reminders.asked') === null
      """) == "true" && !exactSettingsVisible()
    }
    assertTrue(context.getSystemService(NotificationManager::class.java).areNotificationsEnabled())
    assertFalse("Returning without granting should leave exact alarms off", Alarms.exact(context))
  }

  private fun switchRow(label: String): String = """
    Array.from(($reminders)?.querySelectorAll('label.switch-row') ?? []).find(row =>
      row.querySelector('span')?.firstChild?.textContent === ${JSONObject.quote(label)})
  """

  private fun seedTask() {
    System.loadLibrary("taskies_apk")
    assertEquals("no-accounts", SyncNative.open(context.dataDir.absolutePath))
    SyncNative.close()
    val due = JSONObject().put("date", LocalDate.now().plusDays(1).toString()).put("time", "12:00")
    val task = JSONObject().put("id", TASK_ID).put("projectId", "inbox").put("title", "Exact alarm fixture")
      .put("notes", "").put("due", due).put("priority", 4).put("labels", JSONArray()).put("order", 0)
      .put("parentId", JSONObject.NULL).put("sectionId", JSONObject.NULL).put("start", JSONObject.NULL)
      .put("recurrence", JSONObject.NULL).put("completedAt", JSONObject.NULL).put("reminders", JSONArray())
      .put("createdAt", 1000).put("updatedAt", 1000)
    SQLiteDatabase.openDatabase(File(context.dataDir, "taskies.sqlite3").path, null,
      SQLiteDatabase.OPEN_READWRITE).use { store ->
      store.execSQL("INSERT INTO records (kind, id, value) VALUES ('tasks', ?, ?)", arrayOf(TASK_ID, task.toString()))
    }
  }

  private fun exactSettingsVisible(): Boolean = executeShell("dumpsys activity activities").lineSequence().any { line ->
    line.contains("topResumedActivity") && line.contains("com.android.settings/") &&
      line.contains("\$AlarmsAndRemindersAppActivity")
  }

  private fun executeShell(command: String): String = ParcelFileDescriptor.AutoCloseInputStream(
    instrumentation.uiAutomation.executeShellCommand(command)
  ).bufferedReader().use { it.readText() }

  private fun tap(expression: String, description: String) {
    var position = "null"
    until(description) {
      position = evaluate("""
        (() => {
          const el = $expression;
          if (!el || !el.getClientRects().length) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const rect = el.getBoundingClientRect();
          const x = rect.x + rect.width / 2;
          const y = rect.y + rect.height / 2;
          return el.contains(document.elementFromPoint(x, y)) ? [x * devicePixelRatio, y * devicePixelRatio] : null;
        })()
      """)
      position != "null"
    }
    val center = JSONArray(position)
    val origin = IntArray(2)
    instrumentation.runOnMainSync { requireNotNull(MainActivity.page).getLocationOnScreen(origin) }
    val x = origin[0] + center.getDouble(0).toFloat()
    val y = origin[1] + center.getDouble(1).toFloat()
    val began = SystemClock.uptimeMillis()
    for (action in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
      val event = MotionEvent.obtain(began, SystemClock.uptimeMillis(), action, x, y, 0)
      try {
        event.source = InputDevice.SOURCE_TOUCHSCREEN
        instrumentation.sendPointerSync(event)
      } finally {
        event.recycle()
      }
    }
  }

  private fun evaluate(expression: String): String {
    val done = CountDownLatch(1)
    var result = "null"
    instrumentation.runOnMainSync {
      val view = MainActivity.page
      if (view == null) done.countDown()
      else view.evaluateJavascript(expression) { value ->
        result = value ?: "null"
        done.countDown()
      }
    }
    assertTrue("The installed WebView did not respond", done.await(5, TimeUnit.SECONDS))
    return result
  }

  private fun until(description: String, check: () -> Boolean) {
    val deadline = SystemClock.elapsedRealtime() + 25_000
    while (SystemClock.elapsedRealtime() < deadline) {
      if (check()) return
      SystemClock.sleep(150)
    }
    throw AssertionError("Exact-alarm acceptance timed out: $description")
  }

  private companion object {
    const val TASK_ID = "exact-alarm-permission-task"
  }
}
