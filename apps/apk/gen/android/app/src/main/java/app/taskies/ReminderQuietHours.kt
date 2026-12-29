package app.taskies

import android.icu.util.Calendar
import android.icu.util.GregorianCalendar
import android.icu.util.TimeZone as IcuTimeZone
import java.time.Duration
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.TimeZone
import org.json.JSONArray
import org.json.JSONObject

/** Projects the same civil windows returned by the browser's Rust domain binding. */
internal object QuietWindowNative {
  init {
    System.loadLibrary("taskies_apk")
  }

  @JvmStatic external fun project(after: String, until: String, settings: String): String?
}

/** Resolves the domain's civil boundaries in Android's current zone. */
internal class ReminderQuietHours(
  val settings: JSONObject? = null,
  zone: TimeZone = TimeZone.getDefault(),
) {
  private val zone = IcuTimeZone.getTimeZone(zone.id)
  private val byDay = mutableMapOf<LocalDate, List<Window>>()
  private val settingsJson = settings?.toString()
  private data class Window(val start: Long, val end: Long)

  val enabled: Boolean get() = settingsJson != null

  fun delay(time: Long): Long {
    val options = settingsJson ?: return time
    val day = localDate(time)
    val windows = byDay.getOrPut(day) {
      val from = day.minusDays(1).atStartOfDay().format(DATE_TIME)
      val until = day.plusDays(1).atStartOfDay().format(DATE_TIME)
      val rows = JSONArray(requireNotNull(QuietWindowNative.project(from, until, options)) {
        "The quiet hours settings could not be read."
      })
      (0 until rows.length()).map { index ->
        val row = rows.getJSONObject(index)
        Window(epoch(LocalDateTime.parse(row.getString("start"))), epoch(LocalDateTime.parse(row.getString("end"))))
      }
    }
    return windows.filter { it.start <= time && time < it.end }.maxOfOrNull { it.end } ?: time
  }

  /** A missed reminder waits if the device resumes during another quiet window. */
  fun wakeTime(raw: Long, now: Long): Long {
    val whenDue = delay(raw)
    if (whenDue > now) return whenDue
    val whenResumed = delay(now)
    return if (whenResumed > now) whenResumed else whenDue
  }

  /** A future nominal tick in a repeated hour can have a first projection in the past. */
  fun wakeTime(nominal: LocalDateTime, now: Long): Long {
    val wake = wakeTime(epoch(nominal), now)
    val local = localDateTime(now)
    if (wake > now || nominal <= local) return wake
    // Wait for this repeated hour to reach the tick instead of arming an immediate no-op.
    return wakeTime(now + Duration.between(local, nominal).toMillis(), now)
  }

  fun localDate(time: Long): LocalDate = localDateTime(time).toLocalDate()

  fun localDateTime(time: Long): LocalDateTime {
    val calendar = GregorianCalendar(zone).apply { timeInMillis = time }
    return LocalDateTime.of(calendar.get(Calendar.YEAR), calendar.get(Calendar.MONTH) + 1,
      calendar.get(Calendar.DAY_OF_MONTH), calendar.get(Calendar.HOUR_OF_DAY),
      calendar.get(Calendar.MINUTE), calendar.get(Calendar.SECOND))
  }

  fun epoch(time: LocalDateTime): Long =
    alarmWallClock(zone).apply {
      set(time.year, time.monthValue - 1, time.dayOfMonth, time.hour, time.minute, time.second)
    }.timeInMillis

  private companion object {
    val DATE_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss")
  }
}

/** Match JS local Date: first instant on overlap, gap length forward when skipped. */
internal fun alarmWallClock(zone: IcuTimeZone): GregorianCalendar = GregorianCalendar(zone).apply {
  repeatedWallTimeOption = Calendar.WALLTIME_FIRST
  skippedWallTimeOption = Calendar.WALLTIME_LAST
  clear()
}
