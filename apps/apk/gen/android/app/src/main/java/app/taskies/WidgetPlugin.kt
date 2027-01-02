package app.taskies

import android.app.Activity
import android.webkit.WebView
import app.tauri.plugin.JSObject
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
 * its lists for the home screen widgets, takes the tasks ticked on them and the text typed in
 * quick capture, and learns which route a widget opened the app at.
 */
@TauriPlugin
class WidgetPlugin(private val activity: Activity) : Plugin(activity) {
  override fun load(webView: WebView) {
    super.load(webView)
    WidgetData.listener = { trigger("captured", JSObject()) }
  }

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
    val result = JSObject()
    result.put("items", WidgetData.pendingActions(activity))
    invoke.resolve(result)
  }

  @Command
  fun captured(invoke: Invoke) {
    val result = JSObject()
    result.put("items", WidgetData.captured(activity))
    invoke.resolve(result)
  }

  @Command
  fun ackPending(invoke: Invoke) {
    WidgetData.acknowledgePending(activity, invoke.parseArgs(QueueAckArgs::class.java).ids)
    invoke.resolve()
  }

  @Command
  fun ackCaptured(invoke: Invoke) {
    WidgetData.acknowledgeCaptured(activity, invoke.parseArgs(QueueAckArgs::class.java).ids)
    invoke.resolve()
  }

  @Command
  fun launch(invoke: Invoke) {
    val route: String? = WidgetData.takeRoute()
    invoke.resolveObject(mapOf("route" to route))
  }
}
