package app.taskies

import android.Manifest
import android.app.ActivityOptions
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.graphics.Rect
import android.net.ConnectivityManager
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.io.File
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Uses the installed app, real Android notification actions, WorkManager and clock broadcasts. */
@RunWith(AndroidJUnit4::class)
class OfflineReminderTimezoneTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val app = instrumentation.targetContext
  private val automation get() = instrumentation.uiAutomation
  private val database = File(app.dataDir, "taskies.sqlite3")
  private val alarms = File(app.filesDir, "alarms.json")
  private val actions = File(app.filesDir, "alarm-actions.json")
  private val summary = File(app.filesDir, "daily-summary.json")
  private val fixtureFiles = listOf(
    database, File("$database-wal"), File("$database-shm"), File("$database-journal"),
    alarms, File("$alarms.tmp"), actions, File("$actions.tmp"),
    summary, File("$summary.new"), File("$summary.bak"),
  )

  @Test
  fun localReminderRebasesWithoutReplacingSnooze() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("offlineReminderTimezone") == "true")
    requireFreshProfile()
    try {
      shell("settings put global auto_time_zone 0")
      assertEquals("0", shell("settings get global auto_time_zone"))
      goOffline()
      changeZone("Etc/UTC")

      val now = Instant.now()
      val floating = now.plus(8, ChronoUnit.HOURS).truncatedTo(ChronoUnit.MINUTES)
      val due = now.plusSeconds(50).truncatedTo(ChronoUnit.SECONDS)
      // Five minutes outside the rolling seven-day window after the move to Kolkata.
      val edge = now.plus(7, ChronoUnit.DAYS).plus(5, ChronoUnit.MINUTES).truncatedTo(ChronoUnit.SECONDS)
      val kolkata = ZoneId.of("Asia/Kolkata")
      seedWorkspace(floating, due, LocalDateTime.ofInstant(edge, kolkata).toInstant(ZoneOffset.UTC))
      val records = workspaceRows()
      assertEquals(3, records.size)
      assertEquals(0, accountCount())

      // Initial arming uses the same production entry point as the real broadcast below.
      SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
      val initial = waitForTimers(floating.toEpochMilli(), due.toEpochMilli(), snoozed = false)
      pressSnooze(initial.getValue(SNOOZED_TASK).id)
      val pending = pendingSnooze()
      val deadline = pending.getLong("at") + Alarms.SNOOZE_MINUTES * 60_000L
      waitForTimers(floating.toEpochMilli(), deadline, snoozed = true)
      activityIsClosed()
      assertTrue(isOffline())

      // Ask Android to change system state. Its manifest receiver must enqueue the refresh.
      changeZone(kolkata.id)
      val rebased = LocalDateTime.ofInstant(floating, ZoneOffset.UTC)
        .atZone(kolkata).toInstant().toEpochMilli()
      assertEquals(330 * 60_000L, floating.toEpochMilli() - rebased)
      val refreshed = waitForTimers(rebased, deadline, snoozed = true)
      assertEquals(initial.getValue(FLOATING_TASK).id, refreshed.getValue(FLOATING_TASK).id)
      assertEquals(initial.getValue(SNOOZED_TASK).id, refreshed.getValue(SNOOZED_TASK).id)
      assertEquals(records, workspaceRows())
      assertEquals(0, accountCount())
      val remaining = JSONArray(actions.readText())
      assertEquals(1, remaining.length())
      assertEquals(pending.toString(), remaining.getJSONObject(0).toString())
      assertTrue(isOffline())
      activityIsClosed()

      // No task edit or worker call: only Android's TIME_SET can bring the third task into range.
      shell("settings put global auto_time 0")
      assertEquals("0", shell("settings get global auto_time"))
      assertTrue(edge.isAfter(Instant.now().plus(7, ChronoUnit.DAYS)))
      val advanced = System.currentTimeMillis() + 6 * 60_000L
      assertTrue(advanced < deadline)
      shell("cmd alarm set-time $advanced")
      await("Android to advance its clock", timeout = 5_000L) {
        true.takeIf { System.currentTimeMillis() >= advanced }
      }
      val scheduled = waitForTimers(rebased, deadline, snoozed = true, edge = edge.toEpochMilli())
      assertEquals(refreshed.getValue(FLOATING_TASK).id, scheduled.getValue(FLOATING_TASK).id)
      assertEquals(refreshed.getValue(SNOOZED_TASK).id, scheduled.getValue(SNOOZED_TASK).id)
      assertEquals(records, workspaceRows())
      assertEquals(0, accountCount())
      assertEquals(remaining.toString(), JSONArray(actions.readText()).toString())
      assertTrue(isOffline())
      activityIsClosed()
    } finally {
      // The launcher restores global clock, zone and radio settings even if instrumentation fails.
      try {
        WorkManager.getInstance(app).cancelUniqueWork("taskies-reminder-timezone")
          .result.get(10, TimeUnit.SECONDS)
      } finally {
        instrumentation.runOnMainSync { SyncPage.closeCurrent() }
        Alarms.replace(app, emptyList())
        app.getSystemService(NotificationManager::class.java).cancelAll()
        for (file in fixtureFiles) file.delete()
      }
    }
  }

  @Test
  fun foregroundTakesOverPendingReminderPage() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("foregroundReminder") == "true")
    requireFreshProfile()
    try {
      goOffline()
      val zone = ZoneId.systemDefault()
      val noon = LocalDateTime.now(zone).toLocalDate().plusDays(1).atTime(12, 0)
      val later = noon.plusDays(1)
      val due = Instant.now().plusSeconds(20).truncatedTo(ChronoUnit.SECONDS)
      // seedWorkspace serializes local wall times using the UTC fields of the supplied instants.
      seedWorkspace(noon.toInstant(ZoneOffset.UTC),
        LocalDateTime.ofInstant(due, zone).toInstant(ZoneOffset.UTC), later.toInstant(ZoneOffset.UTC))
      val records = workspaceRows()
      assertEquals(3, records.size)
      assertEquals(0, accountCount())

      // Only the due task is armed. The foreground must pick up both unscheduled tasks.
      val alarm = Alarm(101, SNOOZED_TASK, "Bring the laundry in", "Due", due.toEpochMilli(), "once")
      Alarms.replace(app, listOf(alarm))
      pressSnooze(alarm.id)
      val pending = pendingSnooze()
      val deadline = pending.getLong("at") + Alarms.SNOOZE_MINUTES * 60_000L
      await("the native Snooze timer") { true.takeIf { pendingFireTimes() == listOf(deadline) } }

      // Hold the actual background page just before SyncWorker's first JS poll. Opening
      // Taskies at this point must close the page and release the read-only native store.
      activityIsClosed()
      assertEquals("ready", SyncNative.open(app.dataDir.absolutePath, remindersOnly = true))
      lateinit var background: SyncPage
      try {
        instrumentation.runOnMainSync { background = SyncPage(app, remindersOnly = true) }
      } catch (error: Throwable) {
        SyncNative.close()
        throw error
      }
      assertTrue(!background.ended.isCompleted)
      assertEquals(pending.toString(), pendingSnooze().toString())
      instrumentation.startActivitySync(Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      assertTrue("MainActivity must release the background page", background.ended.isCompleted)
      await("the foreground to consume the queued Snooze") { true.takeUnless { actions.exists() } }
      waitForTimers(noon.atZone(zone).toInstant().toEpochMilli(), deadline, snoozed = true,
        edge = later.atZone(zone).toInstant().toEpochMilli())
      instrumentation.runOnMainSync { assertTrue(MainActivity.created && MainActivity.page != null) }
      assertEquals(records, workspaceRows())
      assertEquals(0, accountCount())
      assertTrue(isOffline())
    } finally {
      instrumentation.runOnMainSync { SyncPage.closeCurrent() }
      Alarms.replace(app, emptyList())
      app.getSystemService(NotificationManager::class.java).cancelAll()
      // The activity owns the open database. Discard this installation after instrumentation.
    }
  }

  @Test
  fun periodicRefreshSchedulesLocalRemindersOffline() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("periodicReminder") == "true")
    requireFreshProfile()
    val scheduler = WorkManager.getInstance(app)
    try {
      goOffline()
      val zone = ZoneId.systemDefault()
      val now = LocalDateTime.now(zone).truncatedTo(ChronoUnit.SECONDS)
      val first = now.plusHours(1)
      val second = first.plusHours(1)
      val edge = first.plusDays(6)
      val fixed = now.plusMinutes(2)
      val fixedEpoch = fixed.atZone(zone).toInstant().toEpochMilli()
      seedWorkspace(first.toInstant(ZoneOffset.UTC), second.toInstant(ZoneOffset.UTC),
        edge.toInstant(ZoneOffset.UTC), fixed = fixed)
      val records = workspaceRows()
      assertEquals(4, records.size)
      assertEquals(0, accountCount())
      assertTrue(pendingFireTimes().isEmpty())

      // Register the same work as MainActivity, without starting an activity, changing the
      // clock, invoking a one-time refresh, or overriding the WorkManager constraints.
      SyncWorker.schedule(app)
      SyncWorker.schedule(app)
      val periodic = await("one periodic reminder job") {
        scheduler.getWorkInfosForUniqueWork("taskies-reminder-refresh").get(5, TimeUnit.SECONDS)
          .singleOrNull { !it.state.isFinished }
      }
      assertEquals(TimeUnit.DAYS.toMillis(1), periodic.periodicityInfo?.repeatIntervalMillis)
      assertEquals(NetworkType.NOT_REQUIRED, periodic.constraints.requiredNetworkType)
      val accountSync = scheduler.getWorkInfosForUniqueWork("taskies-sync").get(5, TimeUnit.SECONDS)
        .single { !it.state.isFinished }
      assertEquals(NetworkType.CONNECTED, accountSync.constraints.requiredNetworkType)
      val armed = waitForTimers(first.atZone(zone).toInstant().toEpochMilli(),
        second.atZone(zone).toInstant().toEpochMilli(), snoozed = false,
        edge = edge.atZone(zone).toInstant().toEpochMilli(), fixed = fixedEpoch, timeout = 90_000L)
      assertEquals(records, workspaceRows())

      val notifications = app.getSystemService(NotificationManager::class.java)
      val fixedId = armed.getValue(FIXED_TASK).id
      val posted = await("the undated task's fixed reminder notification", timeout = 135_000L) {
        notifications.activeNotifications.singleOrNull { it.id == fixedId }?.notification
      }
      assertEquals(fixedEpoch, posted.`when`)
      assertEquals(FIXED_TITLE, posted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
      assertEquals("Scheduled reminder", posted.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
      waitForTimers(first.atZone(zone).toInstant().toEpochMilli(),
        second.atZone(zone).toInstant().toEpochMilli(), snoozed = false,
        edge = edge.atZone(zone).toInstant().toEpochMilli(), timeout = 15_000L)
      assertEquals(records, workspaceRows())
      assertEquals(0, accountCount())
      assertTrue(!actions.exists())
      assertTrue(isOffline())
      activityIsClosed()
    } finally {
      try {
        for (name in listOf("taskies-reminder-refresh", "taskies-sync")) {
          scheduler.cancelUniqueWork(name).result.get(10, TimeUnit.SECONDS)
        }
      } finally {
        instrumentation.runOnMainSync { SyncPage.closeCurrent() }
        Alarms.replace(app, emptyList())
        app.getSystemService(NotificationManager::class.java).cancelAll()
        for (file in fixtureFiles) file.delete()
      }
    }
  }

  @Test
  fun quietHoursHoldAndDeliverOneOfflineReminder() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("quietHoursReminder") == "true")
    requireFreshProfile()
    val scheduler = WorkManager.getInstance(app)
    val notifications = app.getSystemService(NotificationManager::class.java)
    try {
      goOffline()
      val zone = ZoneId.systemDefault()
      val now = Instant.now().truncatedTo(ChronoUnit.SECONDS)
      val first = now.plusSeconds(45)
      val latest = now.plusSeconds(52)
      val end = now.plusSeconds(66).toEpochMilli()
      val deadlines = listOf(first.toEpochMilli(), latest.toEpochMilli())
      val startClock = LocalDateTime.ofInstant(now.minusSeconds(10), zone).format(CLOCK)
      val endClock = LocalDateTime.ofInstant(Instant.ofEpochMilli(end), zone).format(CLOCK)
      val reminders = JSONArray(listOf(first, latest).map {
        JSONObject().put("kind", "atDateTime").put("at", LocalDateTime.ofInstant(it, zone).format(DATE_TIME))
      })
      val notes = "Keep the handwritten observations, even after both reminders have run."
      seedWorkspace { store ->
        val created = now.toEpochMilli()
        insertProject(store, created)
        insert(store, "tasks", task(FIXED_TASK, FIXED_TITLE, first, created)
          .put("due", JSONObject.NULL).put("notes", notes).put("reminders", reminders))
        insert(store, "settings", JSONObject().put("id", "settings").put("order", 0)
          .put("defaults", JSONObject()).put("quietHours", JSONObject().put("start", startClock).put("end", endClock)))
      }
      val tasks = workspaceRows()
      val settings = workspaceRows("settings")
      assertEquals(notes, JSONObject(tasks.single()).getString("notes"))
      assertEquals(startClock, JSONObject(settings.single()).getJSONObject("quietHours").getString("start"))
      assertEquals(0, accountCount())
      assertTrue(pendingFireTimes().isEmpty())

      // The production clock-change worker reads SQLite and arms alarms through the bundled WebView.
      SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
      val armed = await("both raw deadlines to be armed for the end of Quiet Hours") {
        val scheduled = if (alarms.exists()) Alarm.list(alarms.readText()).sortedBy { it.at } else emptyList()
        scheduled.takeIf {
          it.map { alarm -> alarm.at } == deadlines &&
            it.all { alarm -> alarm.taskId == FIXED_TASK && !alarm.fired } &&
            pendingFireTimes() == listOf(end, end)
        }
      }
      assertTrue("The background worker must arm the alarms before the first raw deadline",
        System.currentTimeMillis() < deadlines.first())
      assertEquals(2, armed.map { it.id }.distinct().size)

      fun activeReminders() = notifications.activeNotifications.filter { notification ->
        armed.any { it.id == notification.id }
      }

      // Check across the raw deadlines and stop at the quiet boundary. Querying the
      // NotificationManager can itself cross the boundary, so use Android's post timestamp.
      var sawBothDeadlinesPass = false
      while (System.currentTimeMillis() < end) {
        assertTrue("A reminder posted during Quiet Hours", activeReminders().none { it.postTime < end })
        val checkedAt = System.currentTimeMillis()
        if (checkedAt >= deadlines.last() && checkedAt < end) sawBothDeadlinesPass = true
        SystemClock.sleep(200)
      }
      assertTrue("The test must observe both deadlines pass before Quiet Hours end", sawBothDeadlinesPass)
      val posted = await("one installed reminder after Quiet Hours", timeout = 25_000L) {
        activeReminders().takeIf { it.isNotEmpty() }?.single()
      }
      assertTrue("Android must post the reminder at or after the quiet boundary", posted.postTime >= end)
      assertEquals(armed.last().id, posted.id)
      assertEquals(deadlines.last(), posted.notification.`when`)
      assertEquals(FIXED_TITLE, posted.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
      assertEquals("Scheduled reminder", posted.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
      val delivered = Alarm.list(alarms.readText()).sortedBy { it.at }
      assertEquals(deadlines, delivered.map { it.at })
      assertTrue(delivered.all { it.fired })
      // Android can dispatch same-time alarms separately. Replay both after the receiver claims them.
      armed.forEach { Alarms.ring(app, it) }
      val stillPosted = activeReminders().single()
      assertEquals(posted.id, stillPosted.id)
      assertEquals(posted.postTime, stillPosted.postTime)
      assertEquals(tasks, workspaceRows())
      assertEquals(settings, workspaceRows("settings"))
      assertEquals(0, accountCount())
      assertTrue(!actions.exists())
      assertTrue(isOffline())
      activityIsClosed()
    } finally {
      try {
        scheduler.cancelUniqueWork("taskies-reminder-timezone").result.get(10, TimeUnit.SECONDS)
      } finally {
        instrumentation.runOnMainSync { SyncPage.closeCurrent() }
        Alarms.replace(app, emptyList())
        notifications.cancelAll()
        for (file in fixtureFiles) file.delete()
      }
    }
  }

  /** A separate local schedule on the same disposable, notification-enabled emulator. */
  private fun checkOvernightSummaryEdit() {
    DailySummaries.update(app, null, null)
    check(summary.delete())
    val original = TimeZone.getDefault()
    try {
      // Keep the process between 09:00 and 17:00 without changing the emulator clock.
      val now = Instant.now()
      val zone = listOf("UTC", "GMT+08:00", "GMT-08:00").map(ZoneId::of)
        .first { now.atZone(it).hour in 9..16 }
      TimeZone.setDefault(TimeZone.getTimeZone(zone.id))
      val today = now.atZone(zone).toLocalDate()
      val quiet = JSONObject().put("start", "22:00:00").put("end", "07:00:00")
      fun update(day: String, time: String, body: String) {
        val row = JSONObject().put("day", day).put("localAt", "${day}T$time").put("body", body)
        val payload = JSONObject().put("time", time).put("days", JSONArray().put(row))
        DailySummaries.update(app, payload.toString(), quiet)
      }

      update(today.minusDays(1).toString(), "23:00:00", "Deferred summary")
      val delivered = JSONObject(summary.readText())
      assertEquals(today.toString(), delivered.getString("lastDelivered"))
      // Tonight's slot remains eligible for tomorrow morning.
      assertEquals(today.toString(), delivered.getString("pendingDay"))
      val notifications = app.getSystemService(NotificationManager::class.java)
      fun posted() = notifications.activeNotifications.singleOrNull { it.tag == "daily-summary" }
      val first = await("the overnight summary") {
        posted()?.takeIf {
          it.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == "Deferred summary"
        }
      }
      DailySummaries.restore(app)
      update(today.toString(), "08:00:00", "Unexpected repeat")
      assertEquals(today.plusDays(1).toString(), JSONObject(summary.readText()).getString("pendingDay"))
      assertEquals(first.postTime, posted()?.postTime)
    } finally {
      TimeZone.setDefault(original)
    }
  }

  @Test
  fun dailySummaryReadsEditedTaskAndPostsOnceOffline() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("dailySummaryReminder") == "true")
    requireFreshProfile()
    val scheduler = WorkManager.getInstance(app)
    val notifications = app.getSystemService(NotificationManager::class.java)
    val summaryWork = "taskies-daily-summary"
    val clockWork = "taskies-reminder-timezone"
    try {
      goOffline()
      val zone = ZoneId.systemDefault()
      val now = Instant.now().truncatedTo(ChronoUnit.SECONDS)
      val due = now.plusSeconds(50)
      val dueLocal = LocalDateTime.ofInstant(due, zone)
      val day = dueLocal.toLocalDate().toString()
      val dueMillis = due.toEpochMilli()
      val originalTitle = "Original daily summary title"
      val updatedTitle = "Updated after the daily summary was armed"
      seedWorkspace { store ->
        val created = now.toEpochMilli()
        insertProject(store, created)
        val localDue = dueLocal.toLocalDate().atStartOfDay().toInstant(ZoneOffset.UTC)
        insert(store, "tasks", task(FIXED_TASK, originalTitle, localDue, created)
          .put("reminders", JSONArray()).put("notes", "Task notes must survive a summary."))
        insert(store, "settings", JSONObject().put("id", "settings").put("order", 0)
          .put("defaults", JSONObject()).put("dailySummaryTime", dueLocal.format(CLOCK)))
      }
      val task = JSONObject(workspaceRows().single())
      val settings = workspaceRows("settings")
      assertEquals(0, accountCount())

      fun activeSummaries() = notifications.activeNotifications.filter { it.tag == "daily-summary" }
      fun finished(name: String, count: Int) = await("the installed $name worker to finish") {
        val work = scheduler.getWorkInfosForUniqueWork(name).get(5, TimeUnit.SECONDS)
        true.takeIf { work.size == count && work.all { it.state == WorkInfo.State.SUCCEEDED } }
      }

      // Arm through the installed read-only worker. The activity must never see either title.
      SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
      finished(clockWork, 1)
      await("the real Android summary timer") {
        true.takeIf { pendingFireTimes(DailySummaries.WAKE) == listOf(dueMillis) }
      }
      assertEquals(day, JSONObject(summary.readText()).getString("pendingDay"))
      assertTrue(!summary.readText().contains(originalTitle))
      assertTrue(scheduler.getWorkInfosForUniqueWork(summaryWork).get(5, TimeUnit.SECONDS).isEmpty())
      assertTrue(activeSummaries().isEmpty())
      assertTrue(pendingFireTimes().isEmpty())

      // Edit the database after arming and leave the process alone until AlarmManager wakes it.
      val edited = task.put("title", updatedTitle).put("updatedAt", System.currentTimeMillis()).toString()
      SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
        store.execSQL("UPDATE records SET value = ? WHERE kind = 'tasks' AND id = ?", arrayOf(edited, FIXED_TASK))
      }
      assertEquals(listOf(edited), workspaceRows())
      assertTrue("The task must be edited before the daily summary wake", System.currentTimeMillis() < dueMillis)

      val posted = await("the installed daily summary notification", timeout = 95_000L) {
        activeSummaries().takeIf { it.isNotEmpty() }?.single()
      }
      assertTrue("The daily summary must arrive at or after its timer", posted.postTime >= dueMillis)
      assertEquals("daily-summary", posted.notification.channelId)
      assertEquals("Daily Summary", posted.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
      assertEquals("Today: $updatedTitle", posted.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
      finished(summaryWork, 1)
      assertEquals(day, JSONObject(summary.readText()).getString("lastDelivered"))
      assertTrue(!summary.readText().contains(updatedTitle))

      // A second snapshot with the same due tasks must not post the same summary again.
      SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
      finished(clockWork, 2)
      val unchanged = activeSummaries().single()
      assertEquals(posted.id, unchanged.id)
      assertEquals(posted.postTime, unchanged.postTime)
      assertEquals(listOf(edited), workspaceRows())
      assertEquals(settings, workspaceRows("settings"))
      assertEquals(0, accountCount())
      assertTrue(!actions.exists())
      assertTrue(isOffline())
      checkOvernightSummaryEdit()
      activityIsClosed()
    } finally {
      try {
        for (name in listOf(clockWork, summaryWork)) {
          scheduler.cancelUniqueWork(name).result.get(10, TimeUnit.SECONDS)
        }
      } finally {
        instrumentation.runOnMainSync { SyncPage.closeCurrent() }
        Alarms.replace(app, emptyList())
        DailySummaries.update(app, null, null)
        notifications.cancelAll()
        for (file in fixtureFiles) file.delete()
      }
    }
  }

  @Test
  fun compactIntervalRingsTwiceOfflineWithoutConsumingOrdinarySlots() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("intervalReminder") == "true")
    requireFreshProfile()
    val scheduler = WorkManager.getInstance(app)
    val notifications = app.getSystemService(NotificationManager::class.java)
    val clockWork = "taskies-reminder-timezone"
    val title = "Check the offline condition"
    try {
      goOffline()
      val zone = ZoneId.systemDefault()
      val now = Instant.now().truncatedTo(ChronoUnit.SECONDS)
      val first = now.plusSeconds(45)
      val second = first.plusSeconds(60)
      val separate = second.plusSeconds(120)
      fun local(whenDue: Instant) = LocalDateTime.ofInstant(whenDue, zone).format(DATE_TIME)
      seedWorkspace { store ->
        val created = now.toEpochMilli()
        insertProject(store, created)
        val interval = JSONObject().put("kind", "interval").put("at", local(first)).put("minutes", 1)
        insert(store, "tasks", task(FIXED_TASK, title, first, created)
          .put("due", JSONObject.NULL).put("notes", "Keep these readings.")
          .put("reminders", JSONArray().put(interval)))
        val once = JSONObject().put("kind", "atDateTime").put("at", local(separate))
        insert(store, "tasks", task(EDGE_TASK, "An independent reminder", separate, created)
          .put("due", JSONObject.NULL).put("reminders", JSONArray().put(once)))
      }
      val rows = workspaceRows()
      assertEquals(2, rows.size)
      assertEquals(0, accountCount())

      SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
      await("one interval wake and one separate reminder timer") {
        true.takeIf {
          pendingFireTimes(Alarms.INTERVAL_WAKE) == listOf(first.toEpochMilli()) &&
            pendingFireTimes() == listOf(separate.toEpochMilli())
        }
      }
      activityIsClosed()
      fun intervalNotices() = notifications.activeNotifications.filter {
        it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == title
      }
      fun notice(whenDue: Instant) = await("the installed repeating reminder", timeout = 95_000L) {
        intervalNotices().singleOrNull { it.notification.`when` == whenDue.toEpochMilli() }
      }

      val firstPost = notice(first)
      assertTrue(firstPost.postTime >= first.toEpochMilli())
      await("the single wake rearmed on the original cadence") {
        true.takeIf { pendingFireTimes(Alarms.INTERVAL_WAKE) == listOf(second.toEpochMilli()) }
      }
      val secondPost = notice(second)
      assertTrue(secondPost.postTime >= second.toEpochMilli())
      assertEquals(firstPost.id, secondPost.id)
      assertEquals("Repeating reminder",
        secondPost.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
      assertEquals(listOf(separate.toEpochMilli()), pendingFireTimes())
      assertEquals(1, intervalNotices().size)
      assertEquals(rows, workspaceRows())
      assertEquals(0, accountCount())
      assertTrue(!actions.exists())
      assertTrue(isOffline())
      activityIsClosed()
    } finally {
      try {
        scheduler.cancelUniqueWork(clockWork).result.get(10, TimeUnit.SECONDS)
      } finally {
        instrumentation.runOnMainSync { SyncPage.closeCurrent() }
        Alarms.replace(app, emptyList())
        notifications.cancelAll()
        for (file in fixtureFiles) file.delete()
      }
    }
  }

  /** The launcher force-stops Taskies between these two instrumentation processes. */
  @Test
  fun snoozeOptionsSurviveRestartOffline() {
    val phase = InstrumentationRegistry.getArguments().getString("snoozeOptionsPhase")
    assumeTrue(phase == "choose" || phase == "restart")
    val checkpoint = File(app.filesDir, "snooze-options-fixture.json")
    if (phase == "choose") {
      requireFreshProfile()
      check(!checkpoint.exists())
    } else {
      check(checkpoint.exists()) { "Run the installed chooser before checking recovery." }
    }
    var keepFixture = false
    try {
      if (phase == "choose") {
        goOffline()
        val chosen = chooseTomorrow()
        checkpoint.writeText(chosen.toString())
        keepFixture = true
      } else {
        val chosen = JSONObject(checkpoint.readText())
        assertTrue("Taskies must restart", chosen.getInt("pid") != android.os.Process.myPid())
        assertTrue(isOffline())
        assertEquals(chosen.getString("tasks"), JSONArray(workspaceRows()).toString())
        assertEquals(chosen.getString("receipt"), pendingSnooze().toString())
        val saved = Alarm.list(alarms.readText()).filterNot { it.fired }.associateBy { it.taskId }
        assertEquals(chosen.getLong("deadline"), saved.getValue(SNOOZED_TASK).at)
        assertEquals(chosen.getLong("other"), saved.getValue(FLOATING_TASK).at)

        // Rebuild from the installed offline workspace, with no chooser or WebKit state.
        SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
        val timers = waitForTimers(chosen.getLong("other"), chosen.getLong("deadline"), snoozed = true)
        val retry = timers.getValue(SNOOZED_TASK)
        assertEquals(chosen.getString("occurrence"), retry.occurrence)
        assertEquals(chosen.getInt("retryId"), retry.id)
        assertEquals(chosen.getInt("otherId"), timers.getValue(FLOATING_TASK).id)
        assertEquals(chosen.getString("tasks"), JSONArray(workspaceRows()).toString())
        assertEquals(0, accountCount())
        activityIsClosed()
      }
    } finally {
      if (!keepFixture) {
        try {
          WorkManager.getInstance(app).cancelUniqueWork("taskies-reminder-timezone").result.get(10, TimeUnit.SECONDS)
        } finally {
          instrumentation.runOnMainSync { SyncPage.closeCurrent() }
          Alarms.replace(app, emptyList())
          app.getSystemService(NotificationManager::class.java).cancelAll()
          for (file in fixtureFiles + checkpoint) file.delete()
        }
      }
    }
  }

  private fun chooseTomorrow(): JSONObject {
    val zone = ZoneId.systemDefault()
    val now = Instant.now().truncatedTo(ChronoUnit.SECONDS)
    val due = now.plusSeconds(45)
    val other = due.plusSeconds(600)
    val occurrence = LocalDateTime.ofInstant(due, zone).format(DATE_TIME)
    // The existing fixture writer takes the components of its UTC input as local fields.
    fun local(instant: Instant) = LocalDateTime.ofInstant(instant, zone).toInstant(ZoneOffset.UTC)
    seedWorkspace { store ->
      val created = now.toEpochMilli()
      insertProject(store, created)
      insert(store, "tasks", task(SNOOZED_TASK, "Bring the laundry in", local(due), created)
        .put("recurrence", JSONObject().put("rule", "FREQ=DAILY")))
      insert(store, "tasks", task(FLOATING_TASK, "Water plants", local(other), created))
      insert(store, "settings", JSONObject().put("id", "settings").put("order", 0)
        .put("defaults", JSONObject()).put("reminderTime", "11:42:00"))
    }
    val tasks = workspaceRows()
    assertEquals(2, tasks.size)
    SyncWorker.clockChanged(app).result.get(10, TimeUnit.SECONDS)
    val armed = waitForTimers(other.toEpochMilli(), due.toEpochMilli(), snoozed = false)
    val reminder = armed.getValue(SNOOZED_TASK)
    assertEquals(occurrence, reminder.occurrence)
    val notifications = app.getSystemService(NotificationManager::class.java)
    val notice = await("the installed Once reminder", timeout = 95_000L) {
      notifications.activeNotifications.singleOrNull { it.id == reminder.id }?.notification
    }
    assertEquals(Alarms.REMINDERS, notice.channelId)
    assertEquals(due.toEpochMilli(), notice.`when`)
    assertTrue(notice.actions.any { it.title.toString() == "Complete" })
    assertTrue(notice.actions.any { it.title.toString() == "Snooze 15 min" })
    val options = notice.actions.single { it.title.toString() == "Snooze Options" }
    val sender = ActivityOptions.makeBasic()
      .setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED)
    options.actionIntent.send(app, 0, null, null, null, null, sender.toBundle())
    val tomorrow = await("Tomorrow in the native Snooze Options dialog") {
      val root = automation.rootInActiveWindow ?: return@await null
      if (root.packageName?.toString() != app.packageName) return@await null
      root.findAccessibilityNodeInfosByText("Tomorrow").singleOrNull {
        it.isVisibleToUser && it.text?.toString() == "Tomorrow"
      }
    }
    val bounds = Rect()
    tomorrow.getBoundsInScreen(bounds)
    assertTrue(!bounds.isEmpty)
    val before = System.currentTimeMillis()
    shell("input tap ${bounds.centerX()} ${bounds.centerY()}")
    val receipt = pendingSnooze()
    val pressed = receipt.getLong("at")
    assertTrue(pressed in before..System.currentTimeMillis())
    val deadline = Instant.ofEpochMilli(pressed).atZone(zone).toLocalDate()
      .plusDays(1).atTime(11, 42).atZone(zone).toInstant().toEpochMilli()
    assertEquals(occurrence, receipt.getString("occurrence"))
    assertEquals(deadline, receipt.getLong("deadline"))
    val timers = waitForTimers(other.toEpochMilli(), deadline, snoozed = true)
    assertEquals(occurrence, timers.getValue(SNOOZED_TASK).occurrence)
    assertEquals(tasks, workspaceRows())
    assertTrue(isOffline())
    activityIsClosed()
    return JSONObject().put("pid", android.os.Process.myPid()).put("tasks", JSONArray(tasks).toString())
      .put("receipt", receipt.toString()).put("occurrence", occurrence).put("deadline", deadline)
      .put("other", other.toEpochMilli()).put("otherId", armed.getValue(FLOATING_TASK).id)
      .put("retryId", reminder.id)
  }

  @Test
  fun groupedRemindersKeepIndividualActionsAndDismissal() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("groupedReminders") == "true")
    requireFreshProfile()
    val notifications = app.getSystemService(NotificationManager::class.java)
    try {
      goOffline()
      val now = Instant.now()
      val due = now.minusSeconds(1).truncatedTo(ChronoUnit.SECONDS)
      val ids = listOf("group-complete", "group-swipe", "group-last")
      val notices = ids.mapIndexed { index, id ->
        Alarm(70_000 + index, id, "Reminder ${index + 1}", "Scheduled reminder",
          due.toEpochMilli(), "once", occurrence = "2026-12-0${index + 1}")
      }
      seedWorkspace { store ->
        val created = now.toEpochMilli()
        insertProject(store, created)
        for (alarm in notices) insert(store, "tasks", task(alarm.taskId, alarm.title, due, created))
      }
      val records = workspaceRows()
      val unrelatedChannel = "unrelated-fixture"
      notifications.createNotificationChannel(
        NotificationChannel(unrelatedChannel, "Unrelated Fixture", NotificationManager.IMPORTANCE_LOW),
      )
      notifications.notify("unrelated-fixture", 1, Notification.Builder(app, unrelatedChannel)
        .setSmallIcon(android.R.drawable.ic_dialog_info)
        .setContentTitle("Independent Notification")
        .setCategory(Notification.CATEGORY_ALARM)
        .setOngoing(true)
        .build())
      Alarms.replace(app, notices)
      instrumentation.runOnMainSync {
        val receiver = AlarmReceiver()
        for (alarm in notices) receiver.onReceive(app, Intent(app, AlarmReceiver::class.java)
          .setAction(Alarms.FIRE).putExtra(Alarms.EXTRA_ALARM, alarm.json().toString()))
      }

      fun group() = notifications.activeNotifications.filter { it.notification.group == ReminderNotifications.GROUP }
      fun children() = group().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
      fun unrelatedExists() = notifications.activeNotifications.any { it.tag == "unrelated-fixture" && it.id == 1 }
      fun pendingActions() = if (actions.exists()) JSONArray(actions.readText()) else JSONArray()
      val armed = await("three individually actionable reminder notices") {
        children().associateBy { it.id }.takeIf { it.keys == notices.map { alarm -> alarm.id }.toSet() }
      }
      val summary = await("a separate notification group summary") {
        group().singleOrNull { it.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0 }
      }
      assertTrue(summary.notification.actions.isNullOrEmpty())
      assertNull(summary.notification.deleteIntent)
      assertTrue(unrelatedExists())
      for (child in armed.values) {
        assertTrue(child.notification.flags and Notification.FLAG_ONGOING_EVENT == 0)
        assertTrue(child.notification.actions.any { it.title == "Complete" })
        assertTrue(child.notification.actions.any { it.title == "Snooze ${Alarms.SNOOZE_MINUTES} min" })
      }

      val first = notices[0]
      armed.getValue(first.id).notification.actions.single { it.title == "Complete" }.actionIntent.send()
      val remaining = await("only the chosen reminder to leave the group") {
        children().associateBy { it.id }.takeIf { it.keys == notices.drop(1).map { alarm -> alarm.id }.toSet() }
      }
      for ((id, notice) in remaining) assertEquals(armed.getValue(id).postTime, notice.postTime)
      val complete = await("the exact completion action") {
        pendingActions().takeIf { it.length() == 1 }?.getJSONObject(0)
      }
      assertEquals("complete", complete.getString("action"))
      assertEquals(first.taskId, complete.getString("taskId"))
      assertEquals(first.occurrence, complete.getString("occurrence"))

      // Android removes a swiped notice before invoking its delete PendingIntent.
      val second = notices[1]
      notifications.cancel(second.id)
      requireNotNull(armed.getValue(second.id).notification.deleteIntent).send()
      val dismiss = await("only a dismissal action for the removed notice") {
        pendingActions().takeIf { it.length() == 2 }?.getJSONObject(1)
      }
      assertEquals("dismiss", dismiss.getString("action"))
      assertEquals(second.taskId, dismiss.getString("taskId"))
      val last = notices[2]
      assertEquals(last.id, children().single().id)
      assertEquals(armed.getValue(last.id).postTime, children().single().postTime)
      assertTrue(group().any { it.key == summary.key })

      notifications.cancel(last.id)
      requireNotNull(armed.getValue(last.id).notification.deleteIntent).send()
      await("the empty group summary to disappear") { true.takeIf { group().isEmpty() } }
      val finalDismiss = await("the final individual dismissal") {
        pendingActions().takeIf { it.length() == 3 }?.getJSONObject(2)
      }
      assertEquals("dismiss", finalDismiss.getString("action"))
      assertEquals(last.taskId, finalDismiss.getString("taskId"))
      assertTrue(unrelatedExists())
      assertEquals(records, workspaceRows())
      assertEquals(0, accountCount())
      assertTrue(isOffline())
      activityIsClosed()
    } finally {
      Alarms.replace(app, emptyList())
      notifications.cancelAll()
      for (file in fixtureFiles) file.delete()
    }
  }

  @Test
  fun schedulerRefreshClosesOnlyAuthoritativelyStaleNotices() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("staleReminderNotices") == "true")
    requireFreshProfile()
    val notifications = app.getSystemService(NotificationManager::class.java)
    try {
      goOffline()
      val now = Instant.now().truncatedTo(ChronoUnit.SECONDS)
      val old = Alarm(71_001, "stale-recurring", "Previous occurrence", "Reminder",
        now.minusSeconds(4).toEpochMilli(), "fiveTimes", occurrence = "2026-12-01")
      val current = Alarm(71_002, old.taskId, "Current occurrence", "Reminder",
        now.minusSeconds(3).toEpochMilli(), "once", occurrence = "2026-12-02")
      val removed = Alarm(71_003, "stale-removed", "Removed task", "Reminder",
        now.minusSeconds(2).toEpochMilli(), "once")
      val sibling = Alarm(71_004, "stale-sibling", "Unchanged task", "Reminder",
        now.minusSeconds(1).toEpochMilli(), "once")
      val deadline = now.plusSeconds(3_600).toEpochMilli()
      val pressed = now.minusSeconds(10).toEpochMilli()
      val receipt = Alarm(71_005, SNOOZED_TASK, "Snoozed task", "Reminder", now.toEpochMilli(), "once")
        .snoozeAt(deadline, pressed)
      val next = Alarm(71_006, current.taskId, current.title, "Another reminder",
        now.plusSeconds(1_800).toEpochMilli(), "once", occurrence = current.occurrence)
      val madeRecurring = Alarm(71_007, "stale-made-recurring", "One-off notice", "Reminder",
        now.minusSeconds(1).toEpochMilli(), "once")
      val madeOneOff = Alarm(71_008, "stale-made-one-off", "Recurring notice", "Reminder",
        now.minusSeconds(1).toEpochMilli(), "once", occurrence = "2026-12-01")
      val notices = listOf(old, current, removed, sibling, madeRecurring, madeOneOff)
      val taskIds = (notices + receipt).mapTo(mutableSetOf()) { it.taskId }
      seedWorkspace { store ->
        val created = now.toEpochMilli()
        insertProject(store, created)
        for (id in taskIds) insert(store, "tasks", task(id, id, now, created))
      }
      val rows = workspaceRows()
      Alarms.replace(app, notices + receipt)
      instrumentation.runOnMainSync {
        val receiver = AlarmReceiver()
        for (alarm in notices) receiver.onReceive(app, Intent(app, AlarmReceiver::class.java)
          .setAction(Alarms.FIRE).putExtra(Alarms.EXTRA_ALARM, alarm.json().toString()))
      }
      fun posted() = notifications.activeNotifications.filter { it.tag == null }.associateBy { it.id }
      val ids = notices.mapTo(mutableSetOf()) { it.id }
      val initial = await("all original reminder notices") { posted().takeIf { it.keys == ids } }
      assertTrue(initial.getValue(old.id).notification.flags and Notification.FLAG_INSISTENT != 0)

      // An absent occurrence snapshot supplies no evidence that either occurrence is obsolete.
      Alarms.update(app, AlarmUpdate(alarms = listOf(next), taskIds = taskIds))
      assertEquals(initial.mapValues { it.value.postTime }, posted().mapValues { it.value.postTime })
      assertTrue(Alarm.list(alarms.readText()).any { it.id == receipt.id && it.at == deadline })

      // The retry and its receipt survived in the schedule even if the separate queue write was lost.
      assertTrue(actions.delete())
      val occurrences = JSONObject().put(current.taskId, current.occurrence)
        .put(madeRecurring.taskId, "2026-12-02").toString()
      Alarms.update(app, AlarmUpdate(
        alarms = listOf(next),
        taskIds = setOf(current.taskId, sibling.taskId, madeRecurring.taskId, madeOneOff.taskId),
        occurrences = occurrences,
      ))
      val final = await("only the current occurrence and unchanged sibling") {
        posted().takeIf { it.keys == setOf(current.id, sibling.id) }
      }
      assertEquals(initial.getValue(current.id).postTime, final.getValue(current.id).postTime)
      assertEquals(initial.getValue(sibling.id).postTime, final.getValue(sibling.id).postTime)
      assertEquals(listOf(next.at), pendingFireTimes())
      assertTrue(!Alarms.canOpenNotice(app, old))
      Alarms.quiet(app, old)
      assertEquals(setOf(current.id, sibling.id), posted().keys)

      val exact = pendingSnooze()
      assertEquals(receipt.taskId, exact.getString("taskId"))
      assertEquals(pressed, exact.getLong("at"))
      assertEquals(deadline, exact.getLong("deadline"))
      assertEquals(rows, workspaceRows())
      assertEquals(0, accountCount())
      assertTrue(isOffline())
      activityIsClosed()
    } finally {
      Alarms.replace(app, emptyList())
      notifications.cancelAll()
      for (file in fixtureFiles) file.delete()
    }
  }

  private fun requireFreshProfile() {
    check(shell("getprop ro.kernel.qemu") == "1" && shell("getprop ro.build.version.sdk") == "35") {
      "Use the dedicated launcher with a disposable Android 15 emulator."
    }
    activityIsClosed()
    check(fixtureFiles.none(File::exists)) {
      "Install Taskies on a fresh emulator profile before this test."
    }
    assertEquals(PackageManager.PERMISSION_GRANTED, app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
    assertTrue("The fixture needs exact alarm access", app.getSystemService(AlarmManager::class.java).canScheduleExactAlarms())
  }

  private fun goOffline() {
    shell("cmd connectivity airplane-mode enable")
    shell("svc wifi disable")
    shell("svc data disable")
    await("the emulator to go offline") { true.takeIf { isOffline() } }
  }

  private fun pendingSnooze(): JSONObject {
    val pending = await("one native Snooze action") {
      val entries = if (actions.exists()) JSONArray(actions.readText()) else JSONArray()
      entries.takeIf { it.length() == 1 }?.getJSONObject(0)
    }
    assertEquals(SNOOZED_TASK, pending.getString("taskId"))
    assertEquals("snooze", pending.getString("action"))
    return pending
  }

  private fun seedWorkspace(floating: Instant, due: Instant, edge: Instant, fixed: LocalDateTime? = null) {
    seedWorkspace { store ->
      val insertedAt = System.currentTimeMillis()
      insertProject(store, insertedAt)
      insert(store, "tasks", task(FLOATING_TASK, "Water plants", floating, insertedAt))
      insert(store, "tasks", task(SNOOZED_TASK, "Bring the laundry in", due, insertedAt))
      insert(store, "tasks", task(EDGE_TASK, "Return books", edge, insertedAt))
      if (fixed != null) {
        val reminder = JSONObject().put("kind", "atDateTime").put("at", fixed.format(DATE_TIME))
        val undated = task(FIXED_TASK, FIXED_TITLE, fixed.toInstant(ZoneOffset.UTC), insertedAt)
          .put("due", JSONObject.NULL).put("reminders", JSONArray().put(reminder))
        insert(store, "tasks", undated)
      }
    }
  }

  private fun seedWorkspace(seed: (SQLiteDatabase) -> Unit) {
    System.loadLibrary("taskies_apk")
    try {
      assertEquals("no-accounts", SyncNative.open(app.dataDir.absolutePath))
    } finally {
      SyncNative.close()
    }
    SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
      store.beginTransaction()
      try {
        seed(store)
        store.setTransactionSuccessful()
      } finally {
        store.endTransaction()
      }
    }
  }

  private fun insertProject(store: SQLiteDatabase, insertedAt: Long) {
    val project = JSONObject().put("id", PROJECT).put("name", "Reminder fixture")
      .put("createdAt", insertedAt).put("updatedAt", insertedAt)
    insert(store, "projects", project)
  }

  private fun task(id: String, title: String, due: Instant, insertedAt: Long): JSONObject {
    val time = LocalDateTime.ofInstant(due, ZoneOffset.UTC)
    return JSONObject().put("id", id).put("title", title).put("projectId", PROJECT)
      .put("createdAt", insertedAt).put("updatedAt", insertedAt).put("completedAt", JSONObject.NULL)
      .put("due", JSONObject().put("date", time.toLocalDate().toString()).put("time", time.format(CLOCK)))
      .put("reminders", JSONArray().put(JSONObject().put("kind", "atDue")))
      .put("reminderMode", "once")
  }

  private fun insert(store: SQLiteDatabase, kind: String, row: JSONObject) {
    store.execSQL("INSERT INTO records (kind, id, value) VALUES (?, ?, ?)",
      arrayOf(kind, row.getString("id"), row.toString()))
  }

  private fun workspaceRows(kind: String = "tasks"): List<String> =
    SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT value FROM records WHERE kind = ? ORDER BY id", arrayOf(kind)).use { rows ->
        buildList { while (rows.moveToNext()) add(rows.getString(0)) }
      }
    }

  private fun accountCount(): Int =
    SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT count(*) FROM records WHERE kind = 'accounts'", null).use { rows ->
        check(rows.moveToFirst())
        rows.getInt(0)
      }
    }

  private fun pressSnooze(id: Int) {
    val notifications = app.getSystemService(NotificationManager::class.java)
    val posted = await("the installed app's reminder notification", timeout = 60_000L) {
      notifications.activeNotifications.singleOrNull { it.id == id }
    }
    val action = posted.notification.actions.single {
      it.title.toString() == "Snooze ${Alarms.SNOOZE_MINUTES} min"
    }
    action.actionIntent.send()
  }

  private fun waitForTimers(
    floating: Long, retry: Long, snoozed: Boolean, edge: Long? = null, fixed: Long? = null,
    timeout: Long = 35_000L,
  ): Map<String, Alarm> {
    val expected = listOfNotNull(floating, retry, edge, fixed).sorted()
    return await("Taskies FIRE timers at $expected", timeout = timeout) {
      val rows = if (alarms.exists()) Alarm.list(alarms.readText()) else emptyList()
      val active = rows.filter { !it.fired && it.at > System.currentTimeMillis() }
      val byTask = active.associateBy { it.taskId }
      val matching = active.size == expected.size && byTask[EDGE_TASK]?.at == edge &&
        byTask[FIXED_TASK]?.at == fixed && byTask[FLOATING_TASK]?.at == floating &&
        byTask[SNOOZED_TASK]?.at == retry && byTask[SNOOZED_TASK]?.snoozed == snoozed
      byTask.takeIf { matching && pendingFireTimes() == expected }
    }
  }

  private fun pendingFireTimes(action: String = Alarms.FIRE): List<Long> {
    val dump = shell("dumpsys alarm")
    val pending = dump.substringBefore("Pending user blocked background alarms:")
    val packageName = Regex.escape(app.packageName)
    val fire = Regex.escape(action)
    // API 35 prints the original RTC epoch in the pending entry, not in delivery history.
    val entry = Regex("""Alarm\{[^ }]+ type 0 origWhen (\d+) whenElapsed \d+ $packageName\}\s+tag=\*walarm\*:$fire\b""")
    return entry.findAll(pending).map { it.groupValues[1].toLong() }.sorted().toList()
  }

  private fun activityIsClosed() = instrumentation.runOnMainSync {
    assertNull(MainActivity.page)
    assertTrue("The fixture must never launch a Taskies activity", !MainActivity.created)
  }

  private fun isOffline(): Boolean {
    automation.adoptShellPermissionIdentity(Manifest.permission.ACCESS_NETWORK_STATE)
    try {
      return app.getSystemService(ConnectivityManager::class.java).activeNetwork == null
    } finally {
      automation.dropShellPermissionIdentity()
    }
  }

  private fun changeZone(zone: String) {
    shell("cmd alarm set-timezone $zone")
    val expected = ZoneId.of(zone).rules.getOffset(Instant.now())
    await("Android to use $zone") {
      true.takeIf {
        shell("getprop persist.sys.timezone") == zone &&
          ZoneId.systemDefault().rules.getOffset(Instant.now()) == expected
      }
    }
  }

  private fun shell(command: String): String {
    val (output, input, errors) = automation.executeShellCommandRwe(command)
    input.close()
    val text = ParcelFileDescriptor.AutoCloseInputStream(output).bufferedReader().use { it.readText() }
    val error = ParcelFileDescriptor.AutoCloseInputStream(errors).bufferedReader().use { it.readText() }
    check(error.isBlank()) { "An Android fixture command failed: $command" }
    return text.trim()
  }

  private fun <T : Any> await(what: String, timeout: Long = 35_000L, get: () -> T?): T {
    val end = SystemClock.elapsedRealtime() + timeout
    while (SystemClock.elapsedRealtime() < end) {
      get()?.let { return it }
      Thread.sleep(250)
    }
    error("Timed out waiting for $what")
  }

  private companion object {
    const val PROJECT = "reminder-fixture"
    const val FLOATING_TASK = "offline-floating-reminder"
    const val EDGE_TASK = "offline-window-reminder"
    const val SNOOZED_TASK = "offline-snoozed-reminder"
    const val FIXED_TASK = "offline-fixed-reminder"
    const val FIXED_TITLE = "Check greenhouse alarm"
    val CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss")
    val DATE_TIME = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss")
  }
}
