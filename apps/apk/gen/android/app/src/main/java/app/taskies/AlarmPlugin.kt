package app.taskies

import android.app.Activity
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject

@InvokeArg
class ScheduleArgs {
  /** A JSON array of alarms (Alarm.json). */
  lateinit var alarms: String
  lateinit var taskIds: List<String>
  /** Recurring task IDs and their current floating due dates, including tasks outside the week. */
  var occurrences: String? = null
  /** JSON object with the domain's local quiet hours. */
  var quietHours: String? = null
  /** Raw candidates used only to revalidate earlier deferred deliveries. */
  var recentAlarms: String? = null
  /** One local cadence per interval rule, outside the ordinary alarm limit. */
  var intervals: String? = null
  /** The device's local all-day reminder time, used by Tomorrow. */
  var snoozeTime: String? = null
  /** Fresh local daily summary calculation, if enabled. */
  var summary: String? = null
}

@InvokeArg
class SettingsArgs {
  /** `fullScreen`, `exact`, `notifications`, `notificationChannel` or `background`. */
  lateinit var kind: String
  var channel: String? = null
}

/**
 * The `alarms` plugin (src/alarms.rs registers it, docs/reminders.md): the web app hands over
 * the coming week's reminders, takes what was pressed on them, and checks the permissions an
 * alarm needs.
 */
@TauriPlugin
class AlarmPlugin(private val activity: Activity) : Plugin(activity) {
  @Volatile private var ownerView: WebView? = null

  override fun load(webView: WebView) {
    super.load(webView)
    ownerView = webView
    Alarms.listener = { trigger("action", JSObject()) }
  }

  @Command
  fun schedule(invoke: Invoke) {
    activity.runOnUiThread {
      try {
        check(ownerView != null && ownerView === MainActivity.page) {
          "The reminder schedule belongs to a different activity."
        }
        val args = invoke.parseArgs(ScheduleArgs::class.java)
        val quietHours = args.quietHours?.let(::JSONObject)
        Alarms.update(activity, AlarmUpdate(
          alarms = Alarm.list(args.alarms),
          taskIds = args.taskIds.toSet(),
          occurrences = args.occurrences,
          quietHours = quietHours,
          recentAlarms = args.recentAlarms?.let { Alarm.list(it) }.orEmpty(),
          intervals = args.intervals,
          snoozeTime = args.snoozeTime,
        ))
        DailySummaries.update(activity, args.summary, quietHours)
        invoke.resolve()
      } catch (error: Exception) {
        invoke.reject("The reminders could not be scheduled.", error)
      }
    }
  }

  @Command
  fun pending(invoke: Invoke) {
    val result = JSObject()
    result.put("actions", Alarms.pending(activity))
    invoke.resolve(result)
  }

  @Command
  fun ack(invoke: Invoke) {
    Alarms.acknowledge(activity, invoke.parseArgs(QueueAckArgs::class.java).ids.toSet())
    invoke.resolve()
  }

  @Command
  fun access(invoke: Invoke) {
    val result = JSObject()
    result.put("fullScreen", Alarms.fullScreen(activity))
    result.put("exact", Alarms.exact(activity))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      result.put("backgroundRestricted", activity.getSystemService(ActivityManager::class.java).isBackgroundRestricted)
    }
    result.put("notificationChannels", Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
    invoke.resolve(result)
  }

  @Command
  fun settings(invoke: Invoke) {
    val args = invoke.parseArgs(SettingsArgs::class.java)
    val target = Uri.parse("package:${activity.packageName}")
    try {
      val intent = when {
        args.kind == "fullScreen" && Build.VERSION.SDK_INT >= 34 ->
          Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, target)
        args.kind == "exact" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ->
          Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, target)
        args.kind == "notificationChannel" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ->
          channelSettings(args.channel)
        args.kind == "notifications" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ->
          Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
        else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, target)
      }
      activity.startActivity(intent)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject("The settings could not be opened.", error)
    }
  }

  private fun channelSettings(channel: String?): Intent {
    val channelId = when (channel) {
      "reminders", "alarms" -> {
        Alarms.ensureChannels(activity)
        if (channel == "reminders") Alarms.REMINDERS else Alarms.ALARMS
      }
      "dailySummary" ->
        DailySummaries.ensureChannel(activity.getSystemService(NotificationManager::class.java))
      else -> error("Unknown notification type.")
    }
    return Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
      .putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
  }
}
