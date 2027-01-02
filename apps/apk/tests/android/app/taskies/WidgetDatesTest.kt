package app.taskies

import androidx.test.ext.junit.runners.AndroidJUnit4
import java.time.Instant
import java.util.TimeZone
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WidgetDatesTest {
  @Test
  fun aRedrawUsesTheNewDeviceDayWithoutRestarting() {
    val original = TimeZone.getDefault()
    val instant = Instant.parse("2026-03-08T07:30:00Z")
    try {
      TimeZone.setDefault(TimeZone.getTimeZone("America/Los_Angeles"))
      val before = WidgetDates(instant)
      assertEquals("2026-03-07", before.today)
      assertEquals("Tomorrow 08:15", before.dueLabel("2026-03-08", "08:15"))

      TimeZone.setDefault(TimeZone.getTimeZone("America/New_York"))
      val after = WidgetDates(instant)
      assertEquals("2026-03-08", after.today)
      assertEquals("Today 08:15", after.dueLabel("2026-03-08", "08:15"))
    } finally {
      TimeZone.setDefault(original)
    }
  }
}
