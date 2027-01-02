package app.taskies

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

internal class WidgetDates(now: Instant = Instant.now()) {
  private val localDay = now.atZone(ZoneId.systemDefault()).toLocalDate()
  val today = localDay.toString()
  private val tomorrow = localDay.plusDays(1).toString()
  private val shortDate = DateTimeFormatter.ofPattern("MMM d", Locale.getDefault())

  fun dueLabel(date: String?, time: String?): String {
    if (date == null) return ""
    val name = when (date) {
      today -> "Today"
      tomorrow -> "Tomorrow"
      else -> try {
        LocalDate.parse(date).format(shortDate)
      } catch (_: DateTimeParseException) {
        date
      }
    }
    return if (time == null) name else "$name $time"
  }
}
