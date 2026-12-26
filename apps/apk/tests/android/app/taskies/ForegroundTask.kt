package app.taskies

import android.database.sqlite.SQLiteDatabase
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

/** Runs against the installed WebView in a fresh emulator app process. */
internal class ForegroundTask(private val taskId: String) {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  val route = "/inbox?task=$taskId"

  fun open(
    title: String,
    estimate: Int? = null,
    seed: (SQLiteDatabase) -> Unit = {},
    finishAfterActions: Boolean = true,
    actions: () -> Unit,
  ) {
    seedTask(title, estimate, seed)
    val activity = instrumentation.startActivitySync(WidgetData.open(context, route)) as MainActivity
    try {
      actions()
    } finally {
      if (finishAfterActions) instrumentation.runOnMainSync { activity.finish() }
    }
  }

  fun back() = instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)

  private fun seedTask(title: String, estimate: Int?, seed: (SQLiteDatabase) -> Unit) {
    System.loadLibrary("taskies_apk")
    assertEquals("no-accounts", SyncNative.open(context.dataDir.absolutePath))
    SyncNative.close()
    val file = File(context.dataDir, "taskies.sqlite3")
    SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
      val row = JSONObject()
        .put("id", taskId).put("projectId", "inbox").put("title", title)
        .put("notes", "").put("priority", 4).put("labels", JSONArray()).put("order", 0)
        .put("sectionId", JSONObject.NULL).put("parentId", JSONObject.NULL)
        .put("due", JSONObject.NULL).put("start", JSONObject.NULL)
        .put("recurrence", JSONObject.NULL).put("completedAt", JSONObject.NULL)
        .put("createdAt", 1000).put("updatedAt", 1000)
      if (estimate != null) row.put("estimateMinutes", estimate)
      store.execSQL("INSERT INTO records (kind, id, value) VALUES ('tasks', ?, ?)",
        arrayOf(taskId, row.toString()))
      seed(store)
    }
  }

  fun tap(expression: String, description: String, minimumSize: Int = 0) {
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
    assertTrue("$description should have a phone-sized touch target",
      position.getDouble(2) >= minimumSize && position.getDouble(3) >= minimumSize)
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

  fun swipeUp(expression: String, description: String) {
    val result = until(description, """
      (() => {
        const el = $expression;
        if (!el || el.scrollHeight <= el.clientHeight) return null;
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const start = rect.top + rect.height * 0.8;
        const end = rect.top + rect.height * 0.25;
        if (!el.contains(document.elementFromPoint(x, start)) ||
            !el.contains(document.elementFromPoint(x, end))) return null;
        return [x, start, end].map(value => Math.round(value * devicePixelRatio));
      })()
    """)
    val position = JSONArray(result)
    val origin = IntArray(2)
    instrumentation.runOnMainSync { requireNotNull(MainActivity.page).getLocationOnScreen(origin) }
    val x = origin[0] + position.getInt(0)
    val start = origin[1] + position.getInt(1)
    val end = origin[1] + position.getInt(2)
    shell("input swipe $x $start $x $end 400")
  }

  fun until(description: String, expression: String): String {
    val deadline = SystemClock.elapsedRealtime() + 30_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val result = evaluate(expression)
      if (result != "null" && result != "false") return result
      Thread.sleep(100)
    }
    throw AssertionError("The Android Task Details check timed out: $description")
  }

  fun evaluate(expression: String): String {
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

  fun shell(command: String) {
    android.os.ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
      .use { assertTrue(it.readBytes().isEmpty()) }
  }
}
