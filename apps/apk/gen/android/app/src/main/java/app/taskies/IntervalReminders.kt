package app.taskies

import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.TimeZone
import org.json.JSONArray
import org.json.JSONObject

private val DATE_TIME = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss")

/** A local recurrence rule. The cursor is part of the same saved schedule as native Snooze. */
internal data class IntervalReminder(
  val key: Key,
  val title: String,
  val body: String,
  val mode: String,
  val cursor: LocalDateTime,
  val awaitingCompletion: Boolean = false,
) {
  data class Key(val taskId: String, val occurrence: String?, val at: LocalDateTime, val minutes: Long)

  // The saved "completed" flag holds delivery only until the workspace refreshes this occurrence.
  fun json(): JSONObject = JSONObject()
    .put("taskId", key.taskId).put("occurrence", key.occurrence).put("at", key.at.format(DATE_TIME))
    .put("minutes", key.minutes).put("title", title).put("body", body).put("mode", mode)
    .put("cursor", cursor.format(DATE_TIME)).put("completed", true.takeIf { awaitingCompletion })

  fun matches(taskId: String, occurrence: String?): Boolean =
    key.taskId == taskId && key.occurrence == occurrence

  fun alarm(at: Long): Alarm {
    // Regular reminder IDs are nonnegative. Replace this task occurrence's previous interval notice.
    val id = (key.taskId to key.occurrence).hashCode() or Int.MIN_VALUE
    return Alarm(id, key.taskId, title, body, at, mode, zoneId = TimeZone.getDefault().id,
      occurrence = key.occurrence, intervalTick = true)
  }

  companion object {
    fun parse(items: JSONArray?, initial: LocalDateTime? = null): List<IntervalReminder> {
      if (items == null) return emptyList()
      return (0 until items.length()).map { index ->
        val item = items.getJSONObject(index)
        val key = Key(item.getString("taskId"), item.optString("occurrence").ifEmpty { null },
          LocalDateTime.parse(item.getString("at")), item.getLong("minutes"))
        require(key.minutes in 1..4_294_967_295L) { "Invalid interval minutes." }
        val cursor = initial ?: LocalDateTime.parse(item.getString("cursor"))
        IntervalReminder(key, item.getString("title"), item.getString("body"),
          item.getString("mode"), cursor, initial == null && item.optBoolean("completed"))
      }.distinctBy { it.key }
    }
  }
}

internal data class IntervalTicks(val latest: LocalDateTime?, val next: LocalDateTime?)

internal object IntervalNative {
  init {
    System.loadLibrary("taskies_apk")
  }

  @JvmStatic private external fun project(probes: String): String?

  /** Ask Rust for the neighboring nominal ticks without walking the missed interval. */
  fun ticks(reminders: List<IntervalReminder>, now: LocalDateTime): List<IntervalTicks> {
    if (reminders.isEmpty()) return emptyList()
    val requests = JSONArray(reminders.map { item ->
      JSONObject().put("at", item.key.at.format(DATE_TIME)).put("minutes", item.key.minutes)
        .put("cursor", maxOf(now, item.cursor).format(DATE_TIME))
    })
    val answers = JSONArray(requireNotNull(project(requests.toString())) {
      "The interval reminder schedule could not be calculated."
    })
    return reminders.indices.map { index ->
      val result = answers.getJSONObject(index)
      fun time(key: String) = if (result.isNull(key)) null else LocalDateTime.parse(result.getString(key))
      IntervalTicks(time("latest"), time("next"))
    }
  }
}
