package app.taskies

import android.app.NotificationManager
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import android.provider.Settings
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.intent.IntentCallback
import androidx.test.runner.intent.IntentMonitorRegistry
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith

/** Opens each system sound and vibration page from the installed Android app. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 26)
class ReminderNotificationSettingsTest {
  @Test
  fun soundAndVibrationButtonsOpenTheMatchingAndroidChannels() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val probeFocus = InstrumentationRegistry.getArguments().getString("probeNotificationFocus") == "true"
    val notifications = context.getSystemService(NotificationManager::class.java)
    val app = ForegroundTask("notification-settings")
    val observed = AtomicReference<String?>()
    val monitor = IntentMonitorRegistry.getInstance()
    val callback = IntentCallback { intent ->
      if (intent.action == Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS &&
        intent.getStringExtra(Settings.EXTRA_APP_PACKAGE) == context.packageName) {
        observed.set(intent.getStringExtra(Settings.EXTRA_CHANNEL_ID))
      }
    }

    app.open("Check notification settings", finishAfterActions = false) {
      app.until("the seeded task details", "Boolean(document.querySelector('dialog.task-sheet[open]'))")
      app.evaluate("location.assign('/settings/general')")
      app.until("the Sound and Vibration settings", """
        location.pathname === '/settings/general' &&
          [...document.querySelectorAll('.pref-page h2')].some(heading => heading.textContent === 'Sound and Vibration')
      """)
      monitor.addIntentCallback(callback)
      try {
        for ((label, channel) in listOf(
          "Reminder Notifications" to "reminders",
          "Ringing Alarms" to "alarms",
          "Daily Summary Notifications" to "daily-summary",
        )) {
          observed.set(null)
          app.tap("""
            Array.from(document.querySelectorAll('button.pref-row')).find(row =>
              row.querySelector('.pref-label')?.textContent === ${JSONObject.quote(label)})
          """, label, minimumSize = 44)
          app.until("Android notification channel settings to appear", "document.hidden")
          assertEquals(channel, observed.get())
          assertNotNull("$label must work before the first notification", notifications.getNotificationChannel(channel))
          val focus = if (probeFocus) focusedWindow() else null
          app.shell("input keyevent KEYCODE_BACK")
          if (focus != null) Log.i("TaskiesFocusProbe", "$channel pre-Back focus: $focus")
          try {
            app.until("return to General settings", "!document.hidden && location.pathname === '/settings/general'")
          } catch (failure: AssertionError) {
            throw AssertionError("Could not return from $label. ${returnState(app)}", failure)
          }
        }
      } finally {
        monitor.removeIntentCallback(callback)
      }
    }
  }

  private fun focusedWindow(): String {
    val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
    return AutoCloseInputStream(automation.executeShellCommand("dumpsys window windows"))
      .bufferedReader().useLines { lines ->
        lines.firstOrNull { it.contains("mCurrentFocus=") }?.trim()
      } ?: "unavailable"
  }

  private fun returnState(app: ForegroundTask): String {
    val component = Regex("""\b[\w.]+/[\w.\x24]+""")
    val resumed = runCatching {
      val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
      AutoCloseInputStream(automation.executeShellCommand("dumpsys activity activities"))
        .bufferedReader().useLines { lines ->
          lines.filter { it.contains("topResumedActivity=") || it.contains("mResumedActivity:") }
            .firstNotNullOfOrNull { component.find(it)?.value }
        }
    }.getOrNull() ?: "unavailable"
    val web = runCatching {
      app.evaluate("({ path: location.pathname, hidden: document.hidden })")
    }.getOrNull() ?: "unavailable"
    return "Resumed activity: $resumed. WebView: $web"
  }
}
