package app.taskies

import android.content.Intent
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var webView: WebView? = null

  /** The system bars and cutout in CSS pixels: top, right, bottom, left. */
  private var insets = floatArrayOf(0f, 0f, 0f, 0f)

  override fun onCreate(savedInstanceState: Bundle?) {
    // The app takes over the store from a background sync (docs/sync.md).
    created = true
    SyncPage.closeCurrent()
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Scheduled backups also run while the app is closed (docs/backup.md).
    BackupWorker.schedule(this)
    SyncWorker.schedule(this)
    // A home screen widget opened the app at a list or task (docs/widgets.md).
    if (savedInstanceState == null) {
      WidgetData.launched(intent)
      // Opening the app from a ringing reminder stops it (docs/reminders.md).
      Alarms.opened(this, intent)
    }
  }

  override fun onResume() {
    super.onResume()
    BackupWorker.foreground = true
  }

  override fun onPause() {
    BackupWorker.foreground = false
    super.onPause()
  }

  override fun onStop() {
    super.onStop()
    SyncWorker.afterLeaving(this)
  }

  override fun onDestroy() {
    if (page === webView) page = null
    super.onDestroy()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    WidgetData.launched(intent)
    Alarms.opened(this, intent)
  }

  // The app draws edge to edge, so the page pads itself with the system bars' size. Newer
  // WebViews pass it as `env(safe-area-inset-*)`; for older ones the page gets the same numbers
  // as `--inset-*` properties (main.css takes the larger of the two).
  override fun onWebViewCreate(webView: WebView) {
    SyncPage.closeCurrent()
    this.webView = webView
    page = webView
    ViewCompat.setOnApplyWindowInsetsListener(webView) { _, windowInsets ->
      // The keyboard counts as a bar at the bottom: edge to edge, the window no longer shrinks
      // for it, so the page lifts its bottom bar, sheets and fields above it instead.
      val bars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      val density = resources.displayMetrics.density
      insets = floatArrayOf(bars.top / density, bars.right / density, bars.bottom / density, bars.left / density)
      share()
      windowInsets
    }
    // The page may not have loaded when the first insets arrive: share them again shortly.
    for (delay in longArrayOf(500, 1500, 4000)) webView.postDelayed({ share() }, delay)
  }

  override fun onWebViewHistoryChanged(webView: WebView) {
    share()
  }

  /** Sets the insets on the page and matches the status bar icons to the page's theme. */
  private fun share() {
    val view = webView ?: return
    val (top, right, bottom, left) = insets.toList()
    val script = "(function(){var s=document.documentElement.style;" +
      "s.setProperty('--inset-top','${top}px');s.setProperty('--inset-right','${right}px');" +
      "s.setProperty('--inset-bottom','${bottom}px');s.setProperty('--inset-left','${left}px');" +
      "return document.documentElement.dataset.theme||'';})()"
    view.evaluateJavascript(script) { theme ->
      val light = !theme.contains("dark")
      val controller = WindowCompat.getInsetsController(window, view)
      controller.isAppearanceLightStatusBars = light
      controller.isAppearanceLightNavigationBars = light
    }
  }

  companion object {
    /** An activity ran in this process, so Tauri owns the store. Main thread only. */
    var created = false
      private set

    /** The app's page while its activity lives, on screen or not. Main thread only. */
    var page: WebView? = null
      private set
  }
}
