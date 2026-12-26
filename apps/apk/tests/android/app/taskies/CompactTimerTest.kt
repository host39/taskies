package app.taskies

import android.database.sqlite.SQLiteDatabase
import android.view.KeyEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** On the disposable CI emulator, opens the installed app through a widget intent and taps its WebView. */
@RunWith(AndroidJUnit4::class)
class CompactTimerTest {
  private val taskId = "timer-ui-fixture"
  private val app = ForegroundTask(taskId)
  private val details = "document.querySelector('section[aria-label=\"Time Tracking\"] [aria-label=\"Time Details\"]')"
  private val progress = "document.querySelector('section[aria-label=\"Time Tracking\"] progress')"
  private val sheet = "document.querySelector('dialog.task-sheet[open]')"
  private val editForm = "document.querySelector('ul[aria-label=\"Time Entries\"] li form')"
  private val editSave = "($editForm)?.querySelector('button[type=\"submit\"]')"

  @Test
  fun compactTimerAndEntriesAtPhoneWidths() {
    app.open("Timer fixture", estimate = 15) {
      compact(360, "light")

      // The phone starts the timer in the fixed sheet footer. The compact row owns pause/resume.
      app.tap(button("Start Timer"), "start timer", minimumSize = 44)
      app.tap(timerButton("Pause Timer"), "pause timer", minimumSize = 44)
      app.until("paused clock", "($details)?.textContent.includes('Paused at ')")
      app.tap(timerButton("Resume Timer"), "resume timer", minimumSize = 44)
      app.until("running clock", "($details)?.textContent.includes('Running for ')")
      app.tap(timerButton("Stop Timer"), "stop timer", minimumSize = 44)
      app.until("timer stopped without opening details",
        "($details)?.getAttribute('aria-expanded') === 'false' && !document.querySelector('[aria-label=\"Pause Timer\"]')")

      app.tap(details, "expand time details")
      app.until("estimate control", "(${field("Estimate")})?.value === '15m'")
      app.tap(button("Log Time"), "open entry form")
      val manualNote = "Manual timer fixture"
      val suffix = " updated"
      val editedNote = manualNote + suffix
      setNote(manualNote)
      app.tap(button("Log Time"), "save entry")
      app.until("add time entry form closed", "!(${field("Note")})")
      app.until("logged entry and over-estimate indicator",
        "Boolean(${entry(manualNote)}) && ($progress)?.hasAttribute('data-over')")

      app.tap("(${entry(manualNote)})?.querySelector('[aria-label^=\"Edit Time Entry\"]')", "edit entry")
      app.until("time entry edit form opened", "($editSave)?.textContent.trim() === 'Save'")
      appendEditNote(manualNote, suffix)
      app.tap(editSave, "save edited entry")
      app.until("edit form closed", "($editForm) === null")
      assertTrue("The edited note was not saved to the local store", storedNote(editedNote))
      app.until("edited note", "Boolean(${entry(editedNote)}) && !(${entry(manualNote)})")

      app.tap("(${entry(editedNote)})?.querySelector('[aria-label^=\"Delete Time Entry\"]')", "delete entry")
      app.until("entry deleted and total below estimate",
        "!(${entry(editedNote)}) && ($progress)?.hasAttribute('data-over') === false")
      app.tap(details, "collapse time details")
      compact(360, "light")

      // Change the real emulator viewport and the actual app theme, then reopen from its route.
      app.shell("wm size 780x1560")
      app.evaluate("location.assign('/settings/general')")
      app.tap("document.querySelector('input[name=\"theme\"][value=\"dark\"]')?.closest('label')", "choose dark theme")
      app.until("dark theme applied", "document.documentElement.dataset.theme === 'dark'")
      app.evaluate("location.assign(${JSONObject.quote(app.route)})")
      compact(390, "dark")
      assertEquals("false", app.evaluate("($progress)?.hasAttribute('data-over')"))
    }
  }

  private fun compact(width: Int, theme: String) {
    app.until("$width px $theme compact timer", """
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
      Array.from(row.querySelectorAll('span')).some(span => span.textContent === ${JSONObject.quote(note)}))
  """

  private fun field(name: String): String = """
    Array.from(document.querySelectorAll('section[aria-label="Time Tracking"] label'))
      .find(label => label.textContent.trim() === ${JSONObject.quote(name)})?.control
  """

  private fun setNote(note: String) {
    app.until("entry note field", "Boolean(${field("Note")})")
    app.evaluate("""
      (() => {
        const input = ${field("Note")};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSONObject.quote(note)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    """)
  }

  private fun appendEditNote(original: String, suffix: String) {
    val note = "Array.from(($editForm)?.querySelectorAll('label') ?? [])" +
      ".find(label => label.textContent.trim() === 'Note')?.control"
    app.until("edit note field shows the stored note", "($note)?.value === ${JSONObject.quote(original)}")
    app.tap(note, "tap edit note field")
    app.until("touch focuses the edit note field", "document.activeElement === ($note)")
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_MOVE_END)
    instrumentation.sendStringSync(suffix)
    app.until("edited note input accepted the new value",
      "($note)?.value === ${JSONObject.quote(original + suffix)}")
  }

  private fun storedNote(note: String): Boolean {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val file = File(context.dataDir, "taskies.sqlite3")
    SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT value FROM records WHERE kind = 'timeEntries'", null).use { entries ->
        while (entries.moveToNext()) {
          val row = JSONObject(entries.getString(0))
          if (row.optString("taskId") == taskId && row.optString("note") == note) return true
        }
      }
    }
    return false
  }
}
