package app.taskies

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.os.SystemClock
import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Two separate processes around a real power-off of a disposable API 35 AVD. */
@RunWith(AndroidJUnit4::class)
class RebootRemindersTest {
  private val app = InstrumentationRegistry.getInstrumentation().targetContext
  private val database = File(app.dataDir, "taskies.sqlite3")
  private val actions = File(app.filesDir, "alarm-actions.json")
  private val checkpoint = File(app.filesDir, "reminder-reboot-fixture.json")
  private val notifications get() = app.getSystemService(NotificationManager::class.java)

  @Test
  fun armBeforePowerOff() {
    requireOptIn()
    assertTrue(!database.exists() && !actions.exists() && !checkpoint.exists())
    assertEquals(PackageManager.PERMISSION_GRANTED, app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
    val now = System.currentTimeMillis()
    val deadline = now + 45_000L
    val ids = setOf(DUE, SNOOZE)
    System.loadLibrary("taskies_apk")
    try {
      assertEquals("no-accounts", SyncNative.open(app.dataDir.absolutePath))
    } finally {
      SyncNative.close()
    }
    SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
      for (id in ids) {
        val row = JSONObject().put("id", id).put("projectId", "inbox").put("title", id)
          .put("notes", "").put("priority", 4).put("labels", JSONArray()).put("order", 0)
          .put("sectionId", JSONObject.NULL).put("parentId", JSONObject.NULL)
          .put("due", JSONObject.NULL).put("start", JSONObject.NULL)
          .put("recurrence", JSONObject.NULL).put("completedAt", JSONObject.NULL)
          .put("createdAt", now).put("updatedAt", now)
          .put("reminders", JSONArray().put(JSONObject().put("kind", "atDue")))
        store.execSQL("INSERT INTO records (kind, id, value) VALUES ('tasks', ?, ?)",
          arrayOf(id, row.toString()))
      }
    }
    val queue = JSONArray().put(JSONObject().put("taskId", SNOOZE)
      .put("action", "snooze").put("at", deadline - Alarms.SNOOZE_MINUTES * 60_000L)).toString()
    actions.writeText(queue)
    Alarms.update(app, listOf(
      Alarm(DUE_ID, DUE, "Reboot reminder", "Due", deadline, "once"),
      Alarm(SNOOZE_ID, SNOOZE, "Reboot snooze", "Snoozed reminder", deadline, "nonstop", snoozed = true),
    ), ids)
    checkpoint.writeText(JSONObject()
      .put("deadline", deadline).put("boot", bootCount()).put("tasks", tasks()).put("queue", queue).toString())
    assertTrue(active().isEmpty())
  }

  @Test
  fun bothMissedAlarmsRingAfterPowerOn() {
    requireOptIn()
    val state = JSONObject(checkpoint.readText())
    assertTrue(bootCount() > state.getInt("boot"))
    assertTrue(System.currentTimeMillis() >= state.getLong("deadline"))
    val end = SystemClock.elapsedRealtime() + 25_000L
    while (active().size != 2 && SystemClock.elapsedRealtime() < end) SystemClock.sleep(100)
    val restored = active().associateBy { it.id }
    val expected = setOf(DUE_ID, SNOOZE_ID)
    if (restored.keys != expected) {
      val claimed = runCatching {
        Alarm.list(File(app.filesDir, "alarms.json").readText())
          .filter { it.id in expected }.associate { it.id to it.fired }
      }.getOrNull()
      val restoredBoot = runCatching {
        File(app.filesDir, "alarm-restored-boot").readText().toIntOrNull()
      }.getOrNull()
      assertEquals(
        "Missed reminders after boot ${bootCount()}, restored boot $restoredBoot, " +
          "saved fixture alarm claims $claimed, notifications enabled ${notifications.areNotificationsEnabled()}",
        expected, restored.keys,
      )
    }
    assertTrue(restored.getValue(SNOOZE_ID).notification.flags and Notification.FLAG_INSISTENT != 0)
    assertEquals(state.getString("queue"), actions.readText())
    assertEquals(state.getString("tasks"), tasks())

    restored.keys.forEach(notifications::cancel)
    // The notification service handles cancellation and posting asynchronously.
    val cancellationDeadline = SystemClock.elapsedRealtime() + 10_000L
    while (active().isNotEmpty() && SystemClock.elapsedRealtime() < cancellationDeadline) SystemClock.sleep(100)
    assertEquals("The original notifications were not cancelled", emptyList<Int>(), active().map { it.id })

    AlarmRestoreReceiver().onReceive(app, Intent(Intent.ACTION_BOOT_COMPLETED))
    val quietDeadline = SystemClock.elapsedRealtime() + 2_000L
    while (SystemClock.elapsedRealtime() < quietDeadline) {
      assertEquals("Boot replay posted another reminder", emptyList<Int>(), active().map { it.id })
      SystemClock.sleep(100)
    }
    assertEquals("Boot replay posted another reminder", emptyList<Int>(), active().map { it.id })
    assertEquals(state.getString("queue"), actions.readText())
    assertEquals(state.getString("tasks"), tasks())
  }

  private fun tasks(): String = SQLiteDatabase.openDatabase(
    database.path, null, SQLiteDatabase.OPEN_READONLY,
  ).use { store ->
    store.rawQuery("SELECT value FROM records WHERE kind = 'tasks' ORDER BY id", null).use { rows ->
      JSONArray().apply { while (rows.moveToNext()) put(rows.getString(0)) }.toString()
    }
  }

  private fun active() = notifications.activeNotifications.filter { it.id in setOf(DUE_ID, SNOOZE_ID) }

  private fun bootCount(): Int = Settings.Global.getInt(app.contentResolver, Settings.Global.BOOT_COUNT)

  private fun requireOptIn() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("rebootReminders") == "true")
  }

  private companion object {
    const val DUE = "reminder-reboot-due"
    const val SNOOZE = "reminder-reboot-snooze"
    const val DUE_ID = 900001
    const val SNOOZE_ID = 900002
  }
}
