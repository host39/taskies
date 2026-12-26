package app.taskies

import android.database.sqlite.SQLiteDatabase
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** On the disposable CI emulator, opens the installed app through a widget intent and taps its WebView. */
@RunWith(AndroidJUnit4::class)
class CompactTimerTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val details = "document.querySelector('section[aria-label=\"Time Tracking\"] [aria-label=\"Time Details\"]')"
  private val progress = "document.querySelector('section[aria-label=\"Time Tracking\"] progress')"
  private val sheet = "document.querySelector('dialog.task-sheet[open]')"

  @Test
  fun compactTimerAndEntriesAtPhoneWidths() {
    seedTask()
    val activity = instrumentation.startActivitySync(WidgetData.open(context, ROUTE)) as MainActivity
    try {
      compact(360, "light")

      // The phone starts the timer in the fixed sheet footer. The compact row owns pause/resume.
      tap(button("Start Timer"), "start timer")
      tap(timerButton("Pause Timer"), "pause timer")
      until("paused clock", "($details)?.textContent.includes('Paused at ')")
      tap(timerButton("Resume Timer"), "resume timer")
      until("running clock", "($details)?.textContent.includes('Running for ')")
      tap(timerButton("Stop Timer"), "stop timer")
      until("timer stopped without opening details",
        "($details)?.getAttribute('aria-expanded') === 'false' && !document.querySelector('[aria-label=\"Pause Timer\"]')")

      tap(details, "expand time details")
      until("estimate control", "(${field("Estimate")})?.value === '15m'")
      tap(button("Log Time"), "open entry form")
      setNote("Manual timer fixture")
      tap(button("Log Time"), "save entry")
      until("logged entry and over-estimate indicator",
        "Boolean(${entry("Manual timer fixture")}) && ($progress)?.hasAttribute('data-over')")

      tap("(${entry("Manual timer fixture")})?.querySelector('[aria-label^=\"Edit Time Entry\"]')", "edit entry")
      setNote("Edited timer fixture")
      tap(button("Save"), "save edited entry")
      until("edited note", "Boolean(${entry("Edited timer fixture")}) && !(${entry("Manual timer fixture")})")

      tap("(${entry("Edited timer fixture")})?.querySelector('[aria-label^=\"Delete Time Entry\"]')", "delete entry")
      until("entry deleted and total below estimate",
        "!(${entry("Edited timer fixture")}) && ($progress)?.hasAttribute('data-over') === false")
      tap(details, "collapse time details")
      compact(360, "light")

      // Change the real emulator viewport and the actual app theme, then reopen from its route.
      shell("wm size 780x1560")
      evaluate("location.assign('/settings/general')")
      tap("document.querySelector('input[name=\"theme\"][value=\"dark\"]')?.closest('label')", "choose dark theme")
      until("dark theme applied", "document.documentElement.dataset.theme === 'dark'")
      evaluate("location.assign(${JSONObject.quote(ROUTE)})")
      compact(390, "dark")
      assertEquals("false", evaluate("($progress)?.hasAttribute('data-over')"))
    } finally {
      instrumentation.runOnMainSync { activity.finish() }
    }
  }

  private fun seedTask() {
    System.loadLibrary("taskies_apk")
    assertEquals("no-accounts", SyncNative.open(context.dataDir.absolutePath))
    SyncNative.close()
    val file = File(context.dataDir, "taskies.sqlite3")
    SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
      val row = JSONObject()
        .put("id", TASK_ID).put("projectId", "inbox").put("title", "Timer fixture")
        .put("notes", "").put("priority", 4).put("labels", JSONArray()).put("order", 0)
        .put("sectionId", JSONObject.NULL).put("parentId", JSONObject.NULL)
        .put("due", JSONObject.NULL).put("start", JSONObject.NULL)
        .put("recurrence", JSONObject.NULL).put("completedAt", JSONObject.NULL)
        .put("estimateMinutes", 15).put("createdAt", 1000).put("updatedAt", 1000)
      store.execSQL("INSERT INTO records (kind, id, value) VALUES ('tasks', ?, ?)",
        arrayOf(TASK_ID, row.toString()))
    }
  }

  private fun compact(width: Int, theme: String) {
    until("$width px $theme compact timer", """
      (() => {
        const details = $details;
        const row = details?.closest('.sheet-row');
        if (!$sheet || !row || details.getAttribute('aria-expanded') !== 'false') return false;
        const bounds = row.getBoundingClientRect();
        return innerWidth === $width && document.documentElement.dataset.theme === '$theme' &&
          bounds.height >= 44 && bounds.height <= 64 && row.scrollWidth <= row.clientWidth + 1 &&
          details.textContent.includes('of 15m') && ($progress)?.max === 900000;
      })()
    """)
  }

  private fun timerButton(name: String): String =
    "document.querySelector('section[aria-label=\"Time Tracking\"] button[aria-label=\"$name\"]')"

  private fun button(name: String): String = """
    Array.from(($sheet)?.querySelectorAll('button') ?? []).find(button =>
      button.getClientRects().length && button.innerText.trim() === ${JSONObject.quote(name)})
  """

  private fun entry(note: String): String = """
    Array.from(document.querySelectorAll('ul[aria-label="Time Entries"] li')).find(row =>
      row.textContent.includes(${JSONObject.quote(note)}))
  """

  private fun field(name: String): String = """
    Array.from(document.querySelectorAll('section[aria-label="Time Tracking"] label'))
      .find(label => label.textContent.trim() === ${JSONObject.quote(name)})?.control
  """

  private fun setNote(note: String) {
    until("entry note field", "Boolean(${field("Note")})")
    evaluate("""
      (() => {
        const input = ${field("Note")};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSONObject.quote(note)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    """)
  }

  private fun tap(expression: String, description: String) {
    val result = until(description, """
      (() => {
        const el = $expression;
        if (!el || el.disabled || !el.getClientRects().length) return null;
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        if (!el.contains(document.elementFromPoint(x, y))) return null;
        return [x * devicePixelRatio, y * devicePixelRatio, rect.width, rect.height];
      })()
    """)
    val position = JSONArray(result)
    val origin = IntArray(2)
    instrumentation.runOnMainSync { requireNotNull(MainActivity.page).getLocationOnScreen(origin) }
    val x = origin[0] + position.getDouble(0).toFloat()
    val y = origin[1] + position.getDouble(1).toFloat()
    if (description in listOf("start timer", "pause timer", "resume timer", "stop timer")) {
      assertTrue("$description should have a phone-sized touch target",
        position.getDouble(2) >= 44 && position.getDouble(3) >= 44)
    }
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

  private fun until(description: String, expression: String): String {
    val deadline = SystemClock.elapsedRealtime() + 30_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val result = evaluate(expression)
      if (result != "null" && result != "false") return result
      Thread.sleep(100)
    }
    throw AssertionError("The Android Task Details check timed out: $description")
  }

  private fun evaluate(expression: String): String {
    var answer = "null"
    val done = CountDownLatch(1)
    instrumentation.runOnMainSync {
      val view = MainActivity.page
      if (view == null) done.countDown()
      else view.evaluateJavascript(expression) { result ->
        answer = result ?: "null"
        done.countDown()
      }
    }
    assertTrue("The installed WebView did not respond", done.await(5, TimeUnit.SECONDS))
    return answer
  }

  private fun shell(command: String) {
    android.os.ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
      .use { assertTrue(it.readBytes().isEmpty()) }
  }

  private companion object {
    const val TASK_ID = "timer-ui-fixture"
    const val ROUTE = "/inbox?task=$TASK_ID"
  }
}
