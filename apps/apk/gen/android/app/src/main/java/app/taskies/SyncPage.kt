package app.taskies

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.annotation.MainThread
import androidx.core.app.NotificationManagerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred
import org.json.JSONArray
import org.json.JSONObject

/** The Rust side of the background sync (apps/apk/src/sync.rs). */
object SyncNative {
  @JvmStatic external fun keys(context: Context)
  fun open(dataDir: String, remindersOnly: Boolean = false): String = openStore(dataDir, remindersOnly)
  @JvmStatic private external fun openStore(dataDir: String, remindersOnly: Boolean): String
  @JvmStatic external fun close()
  @JvmStatic external fun invoke(command: String, args: String): String
  @JvmStatic external fun asset(path: String): ByteArray?
  @JvmStatic external fun policy(): String
}

/**
 * The web app in a web view without a window, for a sync while the app is closed (docs/sync.md,
 * "Android Background Sync"). Tauri needs an activity, so this page gets the app's files and
 * commands straight from the Rust library, and reaches no other address itself. It has the
 * origin of the app's own page, so both share the same local storage.
 */
class SyncPage @MainThread constructor(private val context: Context, private val remindersOnly: Boolean) {
  private val main = Handler(Looper.getMainLooper())
  private val commands = Executors.newFixedThreadPool(4)
  private val policy = SyncNative.policy()
  val view = WebView(context)

  /** Completes when the page is closed. */
  val ended = CompletableDeferred<Unit>()

  /** Puts back what the page took from the widget and alarm queues but has not stored yet. */
  private val taken = mutableListOf<() -> Unit>()
  @Volatile private var closed = false

  init {
    @SuppressLint("SetJavaScriptEnabled")
    view.settings.javaScriptEnabled = true
    view.settings.domStorageEnabled = true
    view.webViewClient = Files()
    WebViewCompat.addWebMessageListener(view, "taskiesHost", setOf(ORIGIN)) { _, message, _, _, reply ->
      val (id, command, args) = message.data.orEmpty().split('\n', limit = 3)
      val respond = Runnable {
        if (closed) return@Runnable
        val answer = try {
          run(command, args)
        } catch (error: Exception) {
          "-$error"
        }
        main.post { if (!closed) reply.postMessage("$id\n$answer") }
      }
      if (!closed) {
        // The schedule commit and activity takeover must have the same ordering on the main thread.
        if (command == "plugin:alarms|schedule") main.post(respond)
        else commands.execute(respond)
      }
    }
    view.loadUrl("$ORIGIN/")
    current = this
  }

  /** `+` and the answer as JSON, or `-` and why it failed. */
  private fun run(command: String, args: String): String {
    if (remindersOnly && command !in reminderCommands) return "-The reminder refresh only reads the workspace."
    return dispatch(command, args)
  }

  private fun dispatch(command: String, args: String): String = when (command) {
    "plugin:widgets|publish" -> {
      WidgetData.publish(context, JSONObject(args).getString("snapshot"))
      "+null"
    }
    "plugin:widgets|pending" -> take {
      val ids = WidgetData.takePending(context)
      taken += { for (id in ids) WidgetData.queue(context, id) }
      JSONObject().put("ids", JSONArray(ids))
    }
    "plugin:widgets|captured" -> take {
      val items = WidgetData.takeCaptured(context)
      taken += {
        val list = JSONArray(items)
        for (index in 0 until list.length()) {
          val item = list.getJSONObject(index)
          WidgetData.capture(context, item.getString("text"), item.getLong("at"))
        }
      }
      JSONObject().put("items", items)
    }
    "plugin:alarms|pending" -> take {
      val actions = Alarms.take(context)
      taken += { Alarms.putBack(context, actions) }
      JSONObject().put("actions", actions)
    }
    "queues_stored" -> take {
      taken.clear()
      null
    }
    "plugin:alarms|schedule" -> take {
      check(current === this) { "The background page no longer owns reminder scheduling." }
      val payload = JSONObject(args)
      val tasks = payload.getJSONArray("taskIds")
      val quietHours = payload.optString("quietHours").takeIf { it.isNotEmpty() }?.let(::JSONObject)
      Alarms.update(context, Alarm.list(payload.getString("alarms")),
        (0 until tasks.length()).map(tasks::getString).toSet(),
        payload.optString("occurrences").takeIf { it.isNotEmpty() },
        quietHours,
        payload.optString("recentAlarms").takeIf { it.isNotEmpty() }?.let { Alarm.list(it) }.orEmpty(),
        payload.optString("intervals").takeIf { it.isNotEmpty() },
        payload.optString("snoozeTime").takeIf { it.isNotEmpty() })
      DailySummaries.update(context, payload.optString("summary").takeIf { it.isNotEmpty() }, quietHours)
      null
    }
    "plugin:notification|is_permission_granted" ->
      "+${NotificationManagerCompat.from(context).areNotificationsEnabled()}"
    "store_load" -> synchronized(taken) {
      if (closed) "-The background page has ended." else SyncNative.invoke(command, args)
    }
    else -> SyncNative.invoke(command, args)
  }

  private fun take(queue: () -> JSONObject?): String = synchronized(taken) {
    if (closed) "-The background sync has ended." else "+${queue()}"
  }

  /** Ends the page; what it had not stored yet stays for the next run. */
  @MainThread
  fun close() {
    synchronized(taken) {
      if (closed) return
      closed = true
      for (putBack in taken) putBack()
    }
    current = null
    SyncNative.close()
    commands.shutdown()
    view.destroy()
    ended.complete(Unit)
  }

  /** Serves the app's files with its Content Security Policy, and nothing else. */
  private inner class Files : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
      val url = request.url
      val path = if (url.path == "/") "/index.html" else url.path.orEmpty()
      val bytes = if ("${url.scheme}://${url.authority}" == ORIGIN) SyncNative.asset(path) else null
      return WebResourceResponse(
        TYPES[path.substringAfterLast('.')] ?: "application/octet-stream",
        null,
        if (bytes == null) 404 else 200,
        if (bytes == null) "Not Found" else "OK",
        mapOf("Content-Security-Policy" to policy, "Cache-Control" to "no-store"),
        ByteArrayInputStream(bytes ?: ByteArray(0)),
      )
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true
  }

  companion object {
    private const val ORIGIN = "http://tauri.localhost"
    private val reminderCommands = setOf("store_load", "plugin:notification|is_permission_granted", "plugin:alarms|schedule")
    private val TYPES = mapOf(
      "html" to "text/html",
      "js" to "text/javascript",
      "css" to "text/css",
      "json" to "application/json",
      "wasm" to "application/wasm",
      "svg" to "image/svg+xml",
    )

    /** The page of the run under way. Only the main thread touches it. */
    private var current: SyncPage? = null

    /** The web view can run the page (WebView 88 and newer). */
    fun supported(): Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)

    /** Ends a run under way: the app itself takes over the store. */
    @MainThread
    fun closeCurrent() {
      current?.close()
    }
  }
}
