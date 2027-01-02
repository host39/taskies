package app.taskies

import android.view.WindowManager.LayoutParams.FLAG_SECURE
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RecoveryWindowTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val app = ForegroundTask("recovery-window")

  @Test
  fun screenshotProtectionFollowsOverlappingRecoveryScreens() {
    val context = instrumentation.targetContext
    val intent = requireNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    val activity = instrumentation.startActivitySync(intent) as MainActivity
    try {
      app.until("the native command bridge", "typeof window.__TAURI_INTERNALS__?.invoke === 'function'")
      assertSecure(activity, false)
      change("enable", true)
      assertSecure(activity, true)
      change("replace", true)
      change("enable", false)
      assertSecure(activity, true)
      change("replace", false)
      assertSecure(activity, false)

      change("closed-before-enable", false)
      change("closed-before-enable", true, success = false)
      assertSecure(activity, false)
    } finally {
      instrumentation.runOnMainSync { activity.finish() }
    }
  }

  private fun change(lease: String, enabled: Boolean, success: Boolean = true) {
    app.evaluate("""
      window.recoveryScreenTest = null;
      window.__TAURI_INTERNALS__.invoke("plugin:credentials|recovery_screen", {
        lease: ${JSONObject.quote(lease)}, enabled: $enabled,
      }).then(() => { window.recoveryScreenTest = "ready"; },
              () => { window.recoveryScreenTest = "refused"; });
      true;
    """)
    val expected = if (success) "ready" else "refused"
    app.until("the recovery screen update", "window.recoveryScreenTest === '$expected'")
  }

  private fun assertSecure(activity: MainActivity, expected: Boolean) {
    instrumentation.runOnMainSync {
      assertEquals(expected, (activity.window.attributes.flags and FLAG_SECURE) != 0)
    }
  }
}
