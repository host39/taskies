package app.taskies

import android.app.ActivityManager
import android.net.Uri
import android.os.SystemClock
import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.intent.IntentCallback
import androidx.test.runner.intent.IntentMonitorRegistry
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Uses a fresh installed app and the emulator's real background restriction. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 35)
class ReminderBackgroundAccessTest {
  @Test
  fun settingsOffersAppInfoOnlyWhileAndroidRestrictsTaskies() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val policy = context.getSystemService(ActivityManager::class.java)
    val app = ForegroundTask("reminder-background-access")
    val appOp = "cmd appops set ${context.packageName} RUN_ANY_IN_BACKGROUND"
    val title = "Check the reminder settings"
    val settings = """
      location.pathname === '/settings/general' &&
        Array.from(document.querySelectorAll('.pref-page h2')).some(heading => heading.textContent === 'Reminders')
    """
    val hint = """
      Array.from(document.querySelectorAll('button.pref-row')).find(row =>
        row.querySelector('.pref-label')?.textContent === 'Check Background Access')
    """
    val target = Uri.fromParts("package", context.packageName, null)
    val opened = AtomicBoolean()
    val callback = IntentCallback { intent ->
      if (intent.action == Settings.ACTION_APPLICATION_DETAILS_SETTINGS && intent.data == target) {
        opened.set(true)
      }
    }
    val monitor = IntentMonitorRegistry.getInstance()
    app.open(title, finishAfterActions = false) {
      // Starting the native activity can return while the WebView is still on about:blank.
      app.until("the seeded task details to load", """
        document.querySelector('dialog.task-sheet[open] textarea[aria-label="Task name"]')?.value === '$title'
      """)
      assertFalse("A fresh install must start without a background restriction", policy.isBackgroundRestricted)
      monitor.addIntentCallback(callback)
      try {
        app.shell("$appOp ignore")
        awaitRestriction(policy, restricted = true)
        app.evaluate("location.assign('/settings/general')")
        app.until("General reminder settings to load", settings)
        app.until("Android background restriction to appear in reminder settings", "Boolean($hint)")
        app.tap(hint, "open Android App Info for Taskies", minimumSize = 44)
        app.until("Android App Info sends the Taskies page to the background", "document.hidden")
        assertTrue("The button must request App Info for this package", opened.get())

        // Lift the simulated restriction explicitly before returning. AppOps default is
        // a platform policy state, which need not resolve to Mode Allowed.
        app.shell("$appOp allow")
        awaitRestriction(policy, restricted = false)
        app.shell("input keyevent KEYCODE_BACK")
        app.until("the hint disappears after returning without the restriction", """
          !document.hidden && ($settings) && !($hint)
        """)
        assertFalse(policy.isBackgroundRestricted)
      } finally {
        monitor.removeIntentCallback(callback)
        app.shell("$appOp allow")
      }
    }
  }

  private fun awaitRestriction(policy: ActivityManager, restricted: Boolean) {
    val deadline = SystemClock.elapsedRealtime() + 5_000
    while (policy.isBackgroundRestricted != restricted && SystemClock.elapsedRealtime() < deadline) {
      SystemClock.sleep(50)
    }
    assertEquals("Android did not apply the requested background policy", restricted, policy.isBackgroundRestricted)
  }
}
