package app.taskies

import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.Settings
import android.view.InputDevice
import android.view.MotionEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.intent.IntentCallback
import androidx.test.runner.intent.IntentMonitorRegistry
import java.io.File
import java.time.LocalDate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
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
    until("Reminders dialog opens", ::exactAlarmFailureState) {
      evaluate("Boolean($reminders)") == "true"
    }
    val due = "(${switchRow("When due")})?.control"
    assertEquals("The fixture must start before either permission prompt", "true", evaluate("""
      ($due)?.checked === false &&
        localStorage.getItem('taskies.reminders.exactAsked') === null &&
        localStorage.getItem('taskies.reminders.asked') === null
    """))
    val target = Uri.fromParts("package", context.packageName, null)
    val targetedRequest = AtomicBoolean()
    val callback = IntentCallback { intent ->
      if (intent.action == Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM && intent.data == target) {
        targetedRequest.set(true)
      }
    }
    val monitor = IntentMonitorRegistry.getInstance()
    monitor.addIntentCallback(callback)
    try {
      tap(due, "add the first reminder")
      until("Android opens the exact-alarm settings for the first reminder", {
        "${exactAlarmFailureState()}, targeted exact-alarm request: ${targetedRequest.get()}"
      }) {
        targetedRequest.get() && exactSettingsVisible()
      }
    } finally {
      monitor.removeIntentCallback(callback)
    }

    // Leave access off and return as a person would, so the app can still explain the missing access.
    executeShell("input keyevent KEYCODE_BACK")
    until("checked reminder and exact-alarm hint after returning", ::exactAlarmFailureState) {
      evaluate("""
        ($due)?.checked === true &&
          ($reminders)?.textContent.includes('Alarms and reminders is off') &&
          localStorage.getItem('taskies.reminders.exactAsked') === '1' &&
          localStorage.getItem('taskies.reminders.asked') === null
      """) == "true" && taskiesVisible()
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

  private fun foregroundComponent(command: String, field: String): String? =
    executeShell(command).lineSequence().filter { it.contains(field) }
      .firstNotNullOfOrNull { FOREGROUND_COMPONENT.find(it)?.value }

  private fun resumedComponent(): String? =
    foregroundComponent("dumpsys activity activities", "topResumedActivity")

  private fun focusedComponent(): String? =
    foregroundComponent("dumpsys window windows", "mCurrentFocus")

  private fun isExactSettings(component: String?): Boolean =
    component?.startsWith("com.android.settings/") == true &&
      component.endsWith("\$AlarmsAndRemindersAppActivity")

  // The caller also requires the actual app-specific Android Settings intent.
  // The system can render that request in either the legacy activity or SPA.
  private fun exactSettingsVisible(): Boolean {
    fun matches(component: String?) = isExactSettings(component) || component == SETTINGS_SPA
    return matches(resumedComponent()) || matches(focusedComponent())
  }

  private fun taskiesVisible(): Boolean =
    resumedComponent()?.startsWith("${context.packageName}/") == true ||
      focusedComponent()?.startsWith("${context.packageName}/") == true

  private fun exactAlarmFailureState(): String {
    val web = runCatching {
      evaluate("""
        (() => ({
          dialogOpen: Boolean($reminders),
          dueChecked: (${switchRow("When due")})?.control?.checked ?? null,
          exactAsked: localStorage.getItem('taskies.reminders.exactAsked') !== null,
          notificationAsked: localStorage.getItem('taskies.reminders.asked') !== null,
          exactHint: ($reminders)?.textContent.includes('Alarms and reminders is off') ?? false,
        }))()
      """)
    }.getOrDefault("unavailable")
    val resumed = runCatching { resumedComponent() }.getOrNull() ?: "unknown"
    val focused = runCatching { focusedComponent() }.getOrNull() ?: "unknown"
    return "Reminder state: $web, top resumed: $resumed, focused window: $focused"
  }

  private fun executeShell(command: String): String = ParcelFileDescriptor.AutoCloseInputStream(
    instrumentation.uiAutomation.executeShellCommand(command)
  ).bufferedReader().use { it.readText() }

  private data class TouchPoint(val x: Int, val y: Int)

  private fun tap(expression: String, description: String) {
    var previous: TouchPoint? = null
    until(description, ::exactAlarmFailureState) {
      val point = touchPoint(expression)
      val stable = point != null && point == previous
      previous = point
      stable
    }
    val (x, y) = requireNotNull(previous)
    val began = SystemClock.uptimeMillis()
    for (action in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
      val event = MotionEvent.obtain(began, SystemClock.uptimeMillis(), action, x.toFloat(), y.toFloat(), 0)
      try {
        event.source = InputDevice.SOURCE_TOUCHSCREEN
        instrumentation.sendPointerSync(event)
      } finally {
        event.recycle()
      }
    }
  }

  private fun touchPoint(expression: String): TouchPoint? {
    val position = evaluate("""
      (() => {
        const el = $expression;
        const dialog = el?.closest('dialog');
        if (!dialog?.open || el.disabled || !el.getClientRects().length ||
            dialog.getAnimations().some(animation => animation.pending || animation.playState === 'running')) {
          return null;
        }
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        if (!el.contains(document.elementFromPoint(x, y))) return null;
        return [Math.round(x * devicePixelRatio), Math.round(y * devicePixelRatio)];
      })()
    """)
    if (position == "null") return null
    val center = JSONArray(position)
    var point: TouchPoint? = null
    instrumentation.runOnMainSync {
      val view = MainActivity.page
      if (view != null && view.isShown && view.hasWindowFocus()) {
        val origin = IntArray(2)
        view.getLocationOnScreen(origin)
        point = TouchPoint(origin[0] + center.getInt(0), origin[1] + center.getInt(1))
      }
    }
    return point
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

  private fun until(description: String, details: () -> String, check: () -> Boolean) {
    val deadline = SystemClock.elapsedRealtime() + 25_000
    while (SystemClock.elapsedRealtime() < deadline) {
      if (check()) return
      SystemClock.sleep(150)
    }
    throw AssertionError("Exact-alarm acceptance timed out: $description. ${details()}")
  }

  private companion object {
    const val TASK_ID = "exact-alarm-permission-task"
    const val SETTINGS_SPA = "com.android.settings/.spa.SpaActivity"
    val FOREGROUND_COMPONENT = Regex("""(?:app\.taskies|com\.android\.settings)/[A-Za-z0-9_.\x24]{1,120}""")
  }
}
