package app.taskies

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray

@InvokeArg
class ScheduleArgs {
  /** A JSON array of alarms (Alarm.json). */
  lateinit var alarms: String
}

@InvokeArg
class SettingsArgs {
  /** `fullScreen`, `exact` or `notifications`. */
  lateinit var kind: String
}

/**
 * The `alarms` plugin (src/alarms.rs registers it, docs/reminders.md): the web app hands over
 * the coming week's reminders, takes what was pressed on them, and checks the permissions an
 * alarm needs.
 */
@TauriPlugin
class AlarmPlugin(private val activity: Activity) : Plugin(activity) {
  override fun load(webView: android.webkit.WebView) {
    super.load(webView)
    Alarms.listener = { trigger("action", JSObject()) }
  }

  @Command
  fun schedule(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ScheduleArgs::class.java)
      val items = JSONArray(args.alarms)
      Alarms.replace(activity, (0 until items.length()).map { Alarm.parse(items.getJSONObject(it)) })
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject("The reminders could not be scheduled.", error)
    }
  }

  @Command
  fun pending(invoke: Invoke) {
    val result = JSObject()
    result.put("actions", Alarms.take(activity))
    invoke.resolve(result)
  }

  @Command
  fun access(invoke: Invoke) {
    val result = JSObject()
    result.put("fullScreen", Alarms.fullScreen(activity))
    result.put("exact", Alarms.exact(activity))
    invoke.resolve(result)
  }

  @Command
  fun settings(invoke: Invoke) {
    val args = invoke.parseArgs(SettingsArgs::class.java)
    val target = Uri.parse("package:${activity.packageName}")
    val intent = when {
      args.kind == "fullScreen" && Build.VERSION.SDK_INT >= 34 ->
        Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, target)
      args.kind == "exact" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ->
        Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, target)
      args.kind == "notifications" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ->
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
          .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
      else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, target)
    }
    try {
      activity.startActivity(intent)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject("The settings could not be opened.", error)
    }
  }
}
