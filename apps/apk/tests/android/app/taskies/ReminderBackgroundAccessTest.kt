package app.taskies

import android.app.ActivityManager
import android.net.Uri
import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.intent.IntentCallback
import androidx.test.runner.intent.IntentMonitorRegistry
import java.util.concurrent.atomic.AtomicBoolean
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
    app.open("Check the reminder settings", finishAfterActions = false) {
      assertFalse("A fresh install must start without a background restriction", policy.isBackgroundRestricted)
      monitor.addIntentCallback(callback)
      try {
        app.shell("$appOp ignore")
        assertTrue("The emulator must apply the restriction", policy.isBackgroundRestricted)
        app.evaluate("location.assign('/settings/general')")
        app.tap(hint, "open Android App Info for Taskies", minimumSize = 44)
        app.until("Android App Info sends the Taskies page to the background", "document.hidden")
        assertTrue("The button must request App Info for this package", opened.get())

        app.shell("$appOp default")
        app.shell("input keyevent KEYCODE_BACK")
        app.until("the hint disappears after returning without the restriction", """
          !document.hidden && document.querySelector('.pref-page') !== null && !($hint)
        """)
        assertFalse(policy.isBackgroundRestricted)
      } finally {
        monitor.removeIntentCallback(callback)
        app.shell("$appOp default")
      }
    }
  }
}
