package app.taskies

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

/**
 * Picks the list a task list widget shows (docs/widgets.md), when the widget is added and when
 * it is reconfigured. The lists come from the app; before the app first ran, the built-in ones.
 */
class TaskListConfigActivity : AppCompatActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Backing out leaves no widget behind.
    setResult(Activity.RESULT_CANCELED)
    val widgetId = intent?.extras?.getInt(
      AppWidgetManager.EXTRA_APPWIDGET_ID,
      AppWidgetManager.INVALID_APPWIDGET_ID,
    ) ?: AppWidgetManager.INVALID_APPWIDGET_ID
    if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
      finish()
      return
    }

    val choices = WidgetData.lists(this)?.map { it.id to it.name } ?: listOf(
      "today" to getString(R.string.widget_today),
      "upcoming" to getString(R.string.widget_upcoming),
      "inbox" to getString(R.string.widget_inbox),
    )
    val current = WidgetData.listId(this, widgetId)
    val padding = (16 * resources.displayMetrics.density).toInt()

    val title = TextView(this)
    title.text = getString(R.string.widget_config_title)
    title.textSize = 20f
    title.setPadding(padding, padding, padding, padding)

    val list = ListView(this)
    list.choiceMode = ListView.CHOICE_MODE_SINGLE
    list.adapter = ArrayAdapter(
      this,
      android.R.layout.simple_list_item_single_choice,
      choices.map { it.second },
    )
    val checked = choices.indexOfFirst { it.first == current }
    if (checked >= 0) list.setItemChecked(checked, true)
    list.setOnItemClickListener { _, _, position, _ -> choose(widgetId, choices[position].first) }

    val root = LinearLayout(this)
    root.orientation = LinearLayout.VERTICAL
    root.fitsSystemWindows = true
    root.addView(title)
    root.addView(
      list,
      LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.MATCH_PARENT,
      ),
    )
    setContentView(root)
  }

  private fun choose(widgetId: Int, listId: String) {
    WidgetData.setListId(this, widgetId, listId)
    WidgetData.refreshLater(this)
    setResult(Activity.RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId))
    finish()
  }
}
