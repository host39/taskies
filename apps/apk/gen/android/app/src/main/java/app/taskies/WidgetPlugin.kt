package app.taskies

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class PublishArgs {
  lateinit var snapshot: String
}

/**
 * The `widgets` plugin (src/widgets.rs registers it, docs/widgets.md): the web app publishes
 * its lists for the home screen widgets, takes the tasks ticked on them, and learns which route
 * a widget opened the app at.
 */
@TauriPlugin
class WidgetPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun publish(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(PublishArgs::class.java)
      WidgetData.publish(activity, args.snapshot)
      WidgetData.refreshLater(activity)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject("The widgets could not be updated.", error)
    }
  }

  @Command
  fun pending(invoke: Invoke) {
    val ids = WidgetData.takePending(activity)
    invoke.resolveObject(mapOf("ids" to ids))
  }

  @Command
  fun launch(invoke: Invoke) {
    val route: String? = WidgetData.takeRoute()
    invoke.resolveObject(mapOf("route" to route))
  }
}
