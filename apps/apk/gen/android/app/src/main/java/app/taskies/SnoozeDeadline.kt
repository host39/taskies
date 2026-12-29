package app.taskies

import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import org.json.JSONObject

internal enum class SnoozeOption(val kind: String, val label: String) {
  FIFTEEN_MINUTES("fifteenMinutes", "15 Minutes"),
  ONE_HOUR("oneHour", "1 Hour"),
  TOMORROW("tomorrow", "Tomorrow"),
  CUSTOM("custom", "Choose Date and Time"),
}

internal enum class SnoozeResult { SCHEDULED, STALE, INVALID_TIME, FAILED }

private object SnoozeNative {
  init {
    System.loadLibrary("taskies_apk")
  }

  @JvmStatic external fun plan(choice: String, now: String, reminderTime: String): String?
}

internal object SnoozeDeadline {
  private val localFormat = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss")

  fun resolve(
    choice: SnoozeOption, local: LocalDateTime?, now: Long, reminderTime: String?,
    zone: TimeZone = TimeZone.getDefault(),
  ): Long? {
    val clock = ReminderQuietHours(zone = zone)
    val selection = JSONObject().put("kind", choice.kind).put("at", local?.format(localFormat))
    val target = SnoozeNative.plan(selection.toString(), clock.localDateTime(now).format(localFormat),
      reminderTime.orEmpty()) ?: return null
    return resolveTarget(JSONObject(target), now, zone)
  }

  fun resolveTarget(target: JSONObject, now: Long, zone: TimeZone): Long? {
    val at = when (target.getString("kind")) {
      "elapsed" -> now + TimeUnit.MINUTES.toMillis(target.getLong("minutes"))
      "local" -> {
        val clock = ReminderQuietHours(zone = zone)
        val local = LocalDateTime.parse(target.getString("at"))
        val deadline = clock.epoch(local)
        // The JVM/ICU moves nonexistent times forward. Keep only the exact requested wall time.
        if (clock.localDateTime(deadline) != local) return null
        deadline
      }
      else -> return null
    }
    return at.takeIf { it > now }
  }
}
