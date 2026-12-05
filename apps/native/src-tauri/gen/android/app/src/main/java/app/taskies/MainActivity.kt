package app.taskies

import android.content.Intent
import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // A home screen widget opened the app at a list or task (docs/widgets.md).
    if (savedInstanceState == null) WidgetData.launched(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    WidgetData.launched(intent)
  }
}
