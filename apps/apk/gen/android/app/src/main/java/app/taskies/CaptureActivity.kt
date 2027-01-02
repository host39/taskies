package app.taskies

import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import java.io.IOException
import org.json.JSONException

/**
 * Quick capture (docs/widgets.md): one focused field over whatever is on screen, opened by the
 * quick add widget and the Quick Settings tile. Enter saves the text in the capture queue and
 * closes; the app adds it as a task with the normal defaults and quick add syntax.
 */
class CaptureActivity : AppCompatActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setGravity(Gravity.TOP)
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)
    val padding = (16 * resources.displayMetrics.density).toInt()

    val field = EditText(this)
    field.hint = getString(R.string.capture_hint)
    field.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
    field.imeOptions = EditorInfo.IME_ACTION_DONE
    field.setSingleLine()
    field.setOnEditorActionListener { _, action, event ->
      when {
        event?.keyCode == KeyEvent.KEYCODE_ENTER -> {
          if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
            save(field.text.toString())
          } else {
            true
          }
        }
        action == EditorInfo.IME_ACTION_DONE -> save(field.text.toString())
        else -> false
      }
    }

    val root = FrameLayout(this)
    root.setPadding(padding, padding, padding, padding)
    root.addView(field)
    setContentView(root)
    window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT)
    field.requestFocus()
  }

  /** Queues the text and closes; an empty field just closes. */
  private fun save(text: String): Boolean {
    if (isFinishing) return true
    val title = text.trim()
    if (title.isNotEmpty()) {
      try {
        WidgetData.capture(this, title, System.currentTimeMillis())
      } catch (_: IOException) {
        Toast.makeText(this, R.string.capture_failed, Toast.LENGTH_SHORT).show()
        return true
      } catch (_: JSONException) {
        Toast.makeText(this, R.string.capture_failed, Toast.LENGTH_SHORT).show()
        return true
      }
      Toast.makeText(this, R.string.capture_saved, Toast.LENGTH_SHORT).show()
    }
    finish()
    return true
  }
}
