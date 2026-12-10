package app.taskies

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import java.lang.ref.WeakReference

/**
 * The alarm on the lock screen (docs/reminders.md): the task, and Complete, Snooze, Open, and
 * Dismiss. The notification behind it keeps ringing until one of them is pressed.
 */
class AlarmActivity : Activity() {
  private var alarm: Alarm? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    } else {
      @Suppress("DEPRECATION")
      window.addFlags(
        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
      )
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    show(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    show(intent)
  }

  override fun onDestroy() {
    if (current?.get() === this) current = null
    super.onDestroy()
  }

  private fun show(intent: Intent?) {
    val next = Alarm.parse(intent?.getStringExtra(Alarms.EXTRA_ALARM))
    if (next == null) {
      finish()
      return
    }
    alarm = next
    current = WeakReference(this)
    setContentView(layout(next))
  }

  private fun act(action: String) {
    val ringing = alarm ?: return
    if (action == "open") {
      // Opening the app counts as handled there (MainActivity calls Alarms.opened).
      Alarms.open(this, ringing).send()
    } else {
      Alarms.act(this, ringing, action)
    }
    finish()
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

  private fun layout(alarm: Alarm): LinearLayout {
    val dark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES
    val background = if (dark) Color.rgb(24, 24, 27) else Color.WHITE
    val text = if (dark) Color.WHITE else Color.rgb(24, 24, 27)
    val muted = if (dark) Color.rgb(161, 161, 170) else Color.rgb(82, 82, 91)
    val accent = Color.rgb(232, 52, 78)

    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setBackgroundColor(background)
      setPadding(dp(32), dp(48), dp(32), dp(48))
    }
    root.addView(
      TextView(this).apply {
        this.text = alarm.title
        setTextColor(text)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
      },
    )
    root.addView(
      TextView(this).apply {
        this.text = alarm.body
        setTextColor(muted)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        gravity = Gravity.CENTER
        setPadding(0, dp(12), 0, dp(40))
      },
    )
    root.addView(button("Complete", accent, Color.WHITE) { act("complete") })
    root.addView(button("Snooze ${Alarms.SNOOZE_MINUTES} min", muted, text, outline = true) { act("snooze") })
    root.addView(button("Open", muted, text, outline = true) { act("open") })
    root.addView(button("Dismiss", muted, text, outline = true) { act("dismiss") })
    return root
  }

  private fun button(
    label: String,
    color: Int,
    textColor: Int,
    outline: Boolean = false,
    onClick: () -> Unit,
  ): Button = Button(this).apply {
    text = label
    isAllCaps = false
    setTextColor(textColor)
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
    stateListAnimator = null
    background = GradientDrawable().apply {
      cornerRadius = dp(28).toFloat()
      if (outline) setStroke(dp(1), color) else setColor(color)
    }
    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(56)).apply {
      topMargin = dp(12)
    }
    setOnClickListener { onClick() }
  }

  companion object {
    private var current: WeakReference<AlarmActivity>? = null

    /** Closes the lock screen alarm of `id` when it was handled elsewhere. */
    fun close(id: Int) {
      val activity = current?.get() ?: return
      activity.runOnUiThread { if (activity.alarm?.id == id) activity.finish() }
    }
  }
}
