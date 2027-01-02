package app.taskies

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.state.updateAppWidgetState
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

// The files the home screen widgets share with the app (docs/widgets.md). The app writes the
// lists (widget.json) through WidgetPlugin; a widget only reads them and queues the ids of the
// tasks ticked on it (widget-pending.json), which the app completes with its own task rules.
// Quick capture queues the typed text (widget-captured.json), which the app adds as tasks.

class WidgetTask(
  val id: String,
  val title: String,
  val date: String?,
  val time: String?,
  val priority: Int,
  val project: String,
  val recurring: Boolean,
  val occurrence: String? = null,
)

class WidgetList(
  val id: String,
  val name: String,
  val route: String,
  val total: Int,
  val tasks: List<WidgetTask>,
)

object WidgetData {
  /** The intent extra that carries the route a widget opens the app at. */
  const val EXTRA_ROUTE = "app.taskies.route"

  /** The list a task list widget shows until it is configured. */
  const val DEFAULT_LIST = "today"

  private const val SNAPSHOT = "widget.json"
  private const val PENDING = "widget-pending.json"
  private const val CAPTURED = "widget-captured.json"
  private const val PREFERENCES = "widgets"

  private val lock = Any()
  private var route: String? = null

  /** Tells the running app that text was captured (`WidgetPlugin` sets it). */
  @Volatile var listener: (() -> Unit)? = null

  // Opening the app

  /** The intent that opens the app at `route` (`/today`, `/projects/<id>?task=<id>`). */
  fun open(context: Context, route: String): Intent {
    // The data makes each widget's intent distinct, so the system keeps one per route.
    val data = Uri.Builder().scheme("taskies").authority("widget")
      .appendQueryParameter("route", route).build()
    return Intent(context, MainActivity::class.java)
      .setAction(Intent.ACTION_VIEW)
      .setData(data)
      .putExtra(EXTRA_ROUTE, route)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
  }

  /** The intent that opens quick capture over the current screen, without the app. */
  fun capture(context: Context): Intent =
    Intent(context, CaptureActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)

  /** Keeps the route of an intent from a widget until the web app asks for it. */
  fun launched(intent: Intent?) {
    val value = intent?.getStringExtra(EXTRA_ROUTE) ?: return
    intent.removeExtra(EXTRA_ROUTE)
    synchronized(lock) { route = value }
  }

  /** The route a widget opened the app at, once. */
  fun takeRoute(): String? = synchronized(lock) {
    val value = route
    route = null
    value
  }

  // Files

  private fun write(context: Context, name: String, text: String) {
    val target = File(context.filesDir, name)
    val temp = File(context.filesDir, "$name.tmp")
    temp.writeText(text)
    if (!temp.renameTo(target)) {
      target.writeText(text)
      temp.delete()
    }
  }

  /** Saves the lists the app computed. */
  fun publish(context: Context, snapshot: String) {
    synchronized(lock) { write(context, SNAPSHOT, snapshot) }
  }

  /** The lists from the app, or null before the app first published them. */
  fun lists(context: Context): List<WidgetList>? {
    val text = synchronized(lock) {
      val file = File(context.filesDir, SNAPSHOT)
      if (file.exists()) file.readText() else null
    } ?: return null
    return try {
      parse(JSONObject(text))
    } catch (error: Exception) {
      null
    }
  }

  internal fun displayedList(context: Context, widgetId: Int): WidgetList? {
    val lists = lists(context) ?: return null
    val selected = listId(context, widgetId)
    return lists.firstOrNull { it.id == selected }
      ?: lists.firstOrNull { it.id == DEFAULT_LIST }
  }

  private fun text(item: JSONObject, key: String): String? =
    if (item.isNull(key)) null else item.getString(key)

  private fun parse(root: JSONObject): List<WidgetList> {
    val lists = root.getJSONArray("lists")
    return (0 until lists.length()).map { index ->
      val list = lists.getJSONObject(index)
      val tasks = list.getJSONArray("tasks")
      WidgetList(
        id = list.getString("id"),
        name = list.getString("name"),
        route = list.getString("route"),
        total = list.optInt("total", tasks.length()),
        tasks = (0 until tasks.length()).map { at ->
          val task = tasks.getJSONObject(at)
          WidgetTask(
            id = task.getString("id"),
            title = task.optString("title"),
            date = text(task, "date"),
            time = text(task, "time"),
            priority = task.optInt("priority", 4),
            project = task.optString("project"),
            recurring = task.optBoolean("recurring"),
            occurrence = text(task, "occurrence"),
          )
        },
      )
    }
  }

  fun pendingActions(context: Context): JSONArray = synchronized(lock) {
    val queue = ActionQueue(context, PENDING)
    val raw = queue.read()
    val items = JSONArray()
    for (index in 0 until raw.length()) {
      val item = raw.get(index)
      items.put(if (item is String) JSONObject().put("taskId", item) else item)
    }
    queue.checkpoint(items)
  }

  fun pending(context: Context): Set<String> = synchronized(lock) {
    val items = pendingActions(context)
    (0 until items.length()).mapNotNull { items.optJSONObject(it)?.optString("taskId") }.toSet()
  }

  fun queue(context: Context, taskId: String, occurrence: String? = null) {
    synchronized(lock) {
      val items = pendingActions(context)
      val exists = (0 until items.length()).any { index ->
        val item = items.optJSONObject(index)
        item != null && item.optString("taskId") == taskId && text(item, "occurrence") == occurrence
      }
      if (!exists) {
        ActionQueue(context, PENDING).append(items,
          JSONObject().put("taskId", taskId).put("occurrence", occurrence))
      }
    }
  }

  fun acknowledgePending(context: Context, ids: List<String>) = synchronized(lock) {
    val queue = ActionQueue(context, PENDING)
    queue.acknowledge(queue.read(), ids.toSet())
  }

  fun capture(context: Context, text: String, at: Long) {
    synchronized(lock) {
      val queue = ActionQueue(context, CAPTURED)
      queue.append(queue.read(), JSONObject().put("text", text).put("at", at))
    }
    listener?.invoke()
  }

  fun captured(context: Context): JSONArray = synchronized(lock) {
    val queue = ActionQueue(context, CAPTURED)
    queue.checkpoint(queue.read())
  }

  fun acknowledgeCaptured(context: Context, ids: List<String>) = synchronized(lock) {
    val queue = ActionQueue(context, CAPTURED)
    queue.acknowledge(queue.read(), ids.toSet())
  }

  // Configuration

  private fun key(widgetId: Int) = "list-$widgetId"

  /** The list a task list widget shows. */
  fun listId(context: Context, widgetId: Int): String =
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
      .getString(key(widgetId), DEFAULT_LIST) ?: DEFAULT_LIST

  fun setListId(context: Context, widgetId: Int, listId: String) {
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
      .edit().putString(key(widgetId), listId).apply()
  }

  fun forget(context: Context, widgetIds: IntArray) {
    val editor = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
    for (widgetId in widgetIds) editor.remove(key(widgetId))
    editor.apply()
  }

  // Redrawing

  /** Redraws every task list widget with the files as they are now. */
  suspend fun refresh(context: Context) {
    val manager = GlanceAppWidgetManager(context)
    val widget = TaskListWidget()
    for (glanceId in manager.getGlanceIds(TaskListWidget::class.java)) {
      // A new version makes a running widget session read the files again.
      updateAppWidgetState(context, glanceId) { state ->
        state[TaskListWidget.VERSION] = (state[TaskListWidget.VERSION] ?: 0L) + 1L
      }
      widget.update(context, glanceId)
    }
  }

  /** `refresh` from code that cannot wait for it. */
  fun refreshLater(context: Context) {
    val app = context.applicationContext
    CoroutineScope(Dispatchers.Default).launch {
      try {
        refresh(app)
      } catch (error: Exception) {
        android.util.Log.w("Taskies", "widgets.refresh.failed", error)
      }
    }
  }
}
