package app.taskies

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.action.ActionParameters
import androidx.glance.action.actionParametersOf
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.appWidgetBackground
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.currentState
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

/**
 * A list of tasks on the home screen (docs/widgets.md): the list the widget was configured with
 * (Today until then), from the lists the app published. Ticking a task queues it for the app,
 * which completes it with the task rules; the widget hides it until then.
 */
class TaskListWidget : GlanceAppWidget() {
  companion object {
    /** Bumped by `WidgetData.refresh` so a running widget reads the files again. */
    val VERSION = longPreferencesKey("version")
  }

  override suspend fun provideGlance(context: Context, id: GlanceId) {
    val widgetId = GlanceAppWidgetManager(context).getAppWidgetId(id)
    provideContent {
      // Reading the state ties this content to WidgetData.refresh.
      currentState(VERSION)
      GlanceTheme {
        Content(context, widgetId)
      }
    }
  }
}

private val DAY = SimpleDateFormat("yyyy-MM-dd", Locale.US)

private fun day(offset: Int): String {
  val calendar = Calendar.getInstance()
  calendar.add(Calendar.DAY_OF_YEAR, offset)
  return DAY.format(calendar.time)
}

/** "Today", "Tomorrow", or a short date such as "Dec 6", with the time when there is one. */
private fun dueLabel(task: WidgetTask, today: String, tomorrow: String): String {
  val date = task.date ?: return ""
  val name = when (date) {
    today -> "Today"
    tomorrow -> "Tomorrow"
    else -> {
      val parsed = try {
        DAY.parse(date)
      } catch (error: Exception) {
        null
      }
      if (parsed == null) date else SimpleDateFormat("MMM d", Locale.getDefault()).format(parsed)
    }
  }
  return if (task.time != null) "$name ${task.time}" else name
}

private fun checkIcon(priority: Int): Int = when (priority) {
  1 -> R.drawable.widget_check_1
  2 -> R.drawable.widget_check_2
  3 -> R.drawable.widget_check_3
  else -> R.drawable.widget_check_4
}

/** The route with a query parameter added (`/today` and `task=<id>` give `/today?task=<id>`). */
private fun withQuery(route: String, query: String): String =
  if (route.contains('?')) "$route&$query" else "$route?$query"

@Composable
private fun Content(context: Context, widgetId: Int) {
  val lists = WidgetData.lists(context)
  val wanted = WidgetData.listId(context, widgetId)
  val list = lists?.firstOrNull { it.id == wanted }
    ?: lists?.firstOrNull { it.id == WidgetData.DEFAULT_LIST }
  val today = day(0)
  val tomorrow = day(1)
  val pending = WidgetData.pending(context)
  // Display only: Today drops tasks dated after the device's date, so the list stays right after
  // midnight until the app publishes again. Which tasks are due is decided by the app.
  val tasks = list?.tasks.orEmpty().filter { task ->
    task.id !in pending && !(list?.id == "today" && task.date != null && task.date > today)
  }
  val count = if (list == null) 0 else maxOf(0, list.total - (list.tasks.size - tasks.size))
  val route = list?.route ?: "/today"

  Column(
    modifier = GlanceModifier
      .fillMaxSize()
      .appWidgetBackground()
      .cornerRadius(16.dp)
      .background(GlanceTheme.colors.background)
      .padding(horizontal = 12.dp, vertical = 8.dp),
  ) {
    Row(
      modifier = GlanceModifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Row(
        modifier = GlanceModifier
          .defaultWeight()
          .clickable(actionStartActivity(WidgetData.open(context, route))),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(
          text = list?.name ?: "Taskies",
          style = TextStyle(
            color = GlanceTheme.colors.onBackground,
            fontSize = 16.sp,
            fontWeight = FontWeight.Bold,
          ),
          maxLines = 1,
        )
        if (list != null) {
          Spacer(GlanceModifier.width(8.dp))
          Text(
            text = count.toString(),
            style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 14.sp),
          )
        }
      }
      Image(
        provider = ImageProvider(R.drawable.widget_add),
        contentDescription = context.getString(R.string.widget_add),
        modifier = GlanceModifier
          .size(32.dp)
          .clickable(actionStartActivity(WidgetData.open(context, withQuery(route, "add=1")))),
      )
    }
    Spacer(GlanceModifier.height(4.dp))
    when {
      list == null -> Message(context, context.getString(R.string.widget_no_data), route)
      tasks.isEmpty() -> Message(
        context,
        context.getString(if (list?.id == "today") R.string.widget_done_today else R.string.widget_empty),
        route,
      )
      else -> LazyColumn(modifier = GlanceModifier.fillMaxSize()) {
        items(tasks, itemId = { task -> task.id.hashCode().toLong() }) { task ->
          TaskRow(context, task, route, today, tomorrow)
        }
      }
    }
  }
}

@Composable
private fun Message(context: Context, text: String, route: String) {
  Box(
    modifier = GlanceModifier
      .fillMaxSize()
      .clickable(actionStartActivity(WidgetData.open(context, route))),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = text,
      style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 14.sp),
    )
  }
}

@Composable
private fun TaskRow(context: Context, task: WidgetTask, route: String, today: String, tomorrow: String) {
  val due = dueLabel(task, today, tomorrow)
  val details = listOf(
    if (task.recurring && due.isNotEmpty()) "$due ↻" else due,
    task.project,
  ).filter { it.isNotEmpty() }.joinToString(" · ")
  val overdue = task.date != null && task.date < today
  val open = WidgetData.open(context, withQuery(route, "task=" + Uri.encode(task.id)))
  Row(
    modifier = GlanceModifier
      .fillMaxWidth()
      .padding(vertical = 4.dp)
      .clickable(actionStartActivity(open)),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Image(
      provider = ImageProvider(checkIcon(task.priority)),
      contentDescription = context.getString(R.string.widget_complete, task.title),
      modifier = GlanceModifier
        .size(36.dp)
        .padding(6.dp)
        .clickable(actionRunCallback<CompleteAction>(actionParametersOf(
          CompleteAction.TASK to task.id,
          CompleteAction.OCCURRENCE to task.occurrence.orEmpty(),
        ))),
    )
    Spacer(GlanceModifier.width(6.dp))
    Column(modifier = GlanceModifier.defaultWeight()) {
      Text(
        text = task.title,
        style = TextStyle(color = GlanceTheme.colors.onBackground, fontSize = 14.sp),
        maxLines = 2,
      )
      if (details.isNotEmpty()) {
        Text(
          text = details,
          style = TextStyle(
            color = if (overdue) GlanceTheme.colors.error else GlanceTheme.colors.onSurfaceVariant,
            fontSize = 12.sp,
          ),
          maxLines = 1,
        )
      }
    }
  }
}

/** A tick on a widget: queues the task for the app and hides it on every task list widget. */
class CompleteAction : ActionCallback {
  companion object {
    val TASK = ActionParameters.Key<String>("task")
    val OCCURRENCE = ActionParameters.Key<String>("occurrence")
  }

  override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
    val id = parameters[TASK] ?: return
    WidgetData.queue(context, id, parameters[OCCURRENCE]?.ifEmpty { null })
    WidgetData.refresh(context)
  }
}

class TaskListReceiver : GlanceAppWidgetReceiver() {
  override val glanceAppWidget: GlanceAppWidget = TaskListWidget()

  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    super.onUpdate(context, appWidgetManager, appWidgetIds)
    // The periodic update (every 30 minutes) also moves Today past midnight.
    WidgetData.refreshLater(context)
  }

  override fun onReceive(context: Context, intent: Intent) {
    super.onReceive(context, intent)
    if (intent.action == Intent.ACTION_TIMEZONE_CHANGED || intent.action == Intent.ACTION_TIME_CHANGED) {
      WidgetData.refreshLater(context)
    }
  }

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    super.onDeleted(context, appWidgetIds)
    WidgetData.forget(context, appWidgetIds)
  }
}
