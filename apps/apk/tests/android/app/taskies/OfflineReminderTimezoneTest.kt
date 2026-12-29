package app.taskies

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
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
