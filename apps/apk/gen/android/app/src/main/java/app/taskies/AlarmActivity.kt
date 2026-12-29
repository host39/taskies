package app.taskies

import android.app.Activity
import android.app.AlertDialog
import android.app.DatePickerDialog
import android.app.Dialog
import android.app.TimePickerDialog
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.format.DateFormat
import android.util.TypedValue
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.lang.ref.WeakReference
import java.time.LocalDate
import java.time.LocalDateTime

/**
 * The lock-screen alarm and the snooze chooser for a notification (docs/reminders.md).
 */
class AlarmActivity : Activity() {
  private var alarm: Alarm? = null
  private var picker: Dialog? = null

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
    show(intent)
  }

  override fun onDestroy() {
    picker?.dismiss()
    if (current?.get() === this) current = null
    super.onDestroy()
  }

  private fun show(intent: Intent?) {
    val next = Alarm.parse(intent?.getStringExtra(Alarms.EXTRA_ALARM))
    if (next == null || !Alarms.canOpenNotice(this, next)) {
      if (alarm?.let { Alarms.canOpenNotice(this, it) } != true) finish()
      return
    }
    picker?.dismiss()
    picker = null
    setIntent(intent)
    alarm = next
    current = WeakReference(this)
    setContentView(layout(next))
    if (intent?.action == Alarms.SNOOZE_OPTIONS) chooseSnooze(next)
  }

  private fun act(action: String) {
    val ringing = alarm ?: return
    if (action == "snooze") {
      snooze(ringing, SnoozeOption.FIFTEEN_MINUTES)
      return
    }
    if (action == "open") {
      // Opening the app counts as handled there (MainActivity calls Alarms.opened).
      Alarms.open(this, ringing).send()
    } else {
      Alarms.act(this, ringing, action)
    }
    finish()
  }

  private fun chooseSnooze(ringing: Alarm) {
    val choices = SnoozeOption.entries
    showPicker(AlertDialog.Builder(this)
      .setTitle("Snooze Options")
      .setItems(choices.map { it.label }.toTypedArray()) { _, index ->
        val choice = choices[index]
        if (choice == SnoozeOption.CUSTOM) chooseDate(ringing)
        else snooze(ringing, choice)
      }
      .setNegativeButton("Cancel") { _, _ -> closeOptions() }
      .create())
  }

  private fun chooseDate(ringing: Alarm) {
    val initial = LocalDateTime.now().plusMinutes(Alarms.SNOOZE_MINUTES.toLong())
    val dialog = DatePickerDialog(this, { _, year, month, day ->
      val date = LocalDate.of(year, month + 1, day)
      showPicker(TimePickerDialog(this, { _, hour, minute ->
        snooze(ringing, SnoozeOption.CUSTOM, date.atTime(hour, minute))
      }, initial.hour, initial.minute, DateFormat.is24HourFormat(this)))
    }, initial.year, initial.monthValue - 1, initial.dayOfMonth)
    dialog.datePicker.minDate = System.currentTimeMillis()
    showPicker(dialog)
  }

  private fun snooze(ringing: Alarm, choice: SnoozeOption, local: LocalDateTime? = null) {
    val result = Alarms.snooze(this, ringing, choice, local)
    if (result == SnoozeResult.SCHEDULED) {
      finish()
      return
    }
    if (isFinishing || isDestroyed) return
    val title = if (result == SnoozeResult.STALE) "Reminder Changed" else "Snooze Unavailable"
    val message = when (result) {
      SnoozeResult.STALE -> "This reminder is no longer active."
      SnoozeResult.INVALID_TIME -> "Choose a future time that exists in this time zone."
      else -> "Taskies could not save the new reminder time."
    }
    val dialog = AlertDialog.Builder(this).setTitle(title).setMessage(message)
    if (result == SnoozeResult.STALE) dialog.setPositiveButton("Close") { _, _ -> finish() }
    else dialog.setPositiveButton("Try Again") { _, _ -> chooseSnooze(ringing) }
      .setNegativeButton("Cancel") { _, _ -> closeOptions() }
    showPicker(dialog.create())
  }

  private fun showPicker(dialog: Dialog) {
    picker?.dismiss()
    picker = dialog
    dialog.setOnCancelListener { closeOptions() }
    dialog.show()
  }

  private fun closeOptions() {
    if (intent?.action == Alarms.SNOOZE_OPTIONS) finish()
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

  private fun layout(alarm: Alarm): ScrollView {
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
    root.addView(button("Snooze Options", muted, text, outline = true) { chooseSnooze(alarm) })
    root.addView(button("Open", muted, text, outline = true) { act("open") })
    root.addView(button("Dismiss", muted, text, outline = true) { act("dismiss") })
    return ScrollView(this).apply {
      isFillViewport = true
      setBackgroundColor(background)
      addView(root)
    }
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

    internal fun close(notice: Alarm.Notice) {
      val activity = current?.get() ?: return
      activity.runOnUiThread {
        if (activity.alarm?.let(notice::matches) == true) activity.finish()
      }
    }
  }
}
