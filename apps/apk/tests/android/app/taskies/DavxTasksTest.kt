package app.taskies

import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 29)
class DavxTasksTest {
  @Test
  fun preservesNotesDatesRecurrenceAndUnmappedColumnsOnAStatusChange() = verifyBoth { tasks, fixture ->
    val due = 1_735_689_600_000L
    val rule = "FREQ=WEEKLY;BYDAY=WE"
    val row = tasks.write("work", "1", null, null, mapOf(
      "title" to "Quarterly reconciliation",
      "notes" to "A long note with a second line\nand a Unicode check ✓",
      "priority" to 5,
      "due" to due,
      "allDay" to true,
      "recurrence" to rule,
    ), "create-work-task")
    val initial = tasks.tasks("work", "1").single()
    fixture.setLocation(initial.id, "Keep this provider field")
    val refreshed = tasks.tasks("work", "1").single()

    assertFalse(tasks.write("work", "1", row.id, refreshed.revision, mapOf("completed" to due), null).conflict)
    val completed = tasks.tasks("work", "1").single()
    assertEquals(initial.title, completed.title)
    assertEquals(initial.notes, completed.notes)
    assertEquals(initial.priority, completed.priority)
    assertEquals(due, completed.due)
    assertTrue(completed.allDay)
    assertEquals(rule, completed.recurrence)
    assertEquals(due, completed.completed)
    assertEquals("Keep this provider field", fixture.location(completed.id))
  }

  @Test
  fun retriesCreatesAndRejectsRacesBeforeUpdateOrDelete() = verifyBoth { tasks, fixture ->
    val first = tasks.write("work", "1", null, null, mapOf("title" to "Keep this task"), "one-create")
    val lostAcknowledgement = tasks.write("work", "1", null, null, mapOf("title" to "Keep this task"), "one-create")
    assertEquals(first.id, lostAcknowledgement.id)
    val task = tasks.tasks("work", "1").single()
    assertEquals("one-create", task.uid)

    fixture.beforeWrite = { fixture.editNotes(task.id, "Other app saved notes") }
    assertTrue(tasks.write("work", "1", task.id, task.revision, mapOf("title" to "A stale edit"), null).conflict)
    val changed = tasks.tasks("work", "1").single()
    assertEquals(task.title, changed.title)
    assertEquals("Other app saved notes", changed.notes)
    assertTrue(tasks.write("work", "1", task.id, task.revision, null, null).conflict)

    assertFalse(tasks.write("work", "1", task.id, changed.revision, null, null).conflict)
    assertTrue(tasks.tasks("work", "1").isEmpty())
    assertFalse(tasks.write("work", "1", task.id, changed.revision, null, null).conflict)
  }

  @Test
  fun missingReadOnlyOrFailedProviderListsCannotChangeData() = verifyBoth { tasks, fixture ->
    assertEquals(listOf("1", "3"), tasks.lists("work").map { it.id }.sorted())
    assertThrows(DavxProblem::class.java) { tasks.tasks("work", "2") }
    assertThrows(DavxProblem::class.java) {
      tasks.write("work", "3", null, null, mapOf("title" to "Should stay local"), "not-written")
    }
    val item = tasks.write("work", "1", null, null, mapOf("title" to "Keep"), "present")
    fixture.failReads = true
    assertThrows(DavxProblem::class.java) { tasks.tasks("work", "1") }
    fixture.failReads = false
    assertEquals(item.id, tasks.tasks("work", "1").single().id)
  }

  @Test
  fun jtxDateEditsPreserveTheOtherDateTimezone() {
    val provider = DavxProvider.Jtx
    DavxProviderFixture(provider).use { fixture ->
      val tasks = DavxTasks(ContentResolver.wrap(fixture), provider)
      val start = 1_735_725_600_000L
      val due = 1_735_736_400_000L
      tasks.write("work", "1", null, null, mapOf(
        "title" to "Prepare across time zones", "start" to start, "due" to due,
        "startTimezone" to "Asia/Kolkata", "dueTimezone" to "Europe/London",
      ), "date-zones")
      val initial = tasks.tasks("work", "1").single()
      assertFalse(tasks.write("work", "1", initial.id, initial.revision,
        mapOf("due" to due + 3_600_000L), null).conflict)

      val edited = tasks.tasks("work", "1").single()
      assertEquals(start, edited.start)
      assertEquals("Asia/Kolkata", edited.startTimezone)
      assertEquals(due + 3_600_000L, edited.due)
      assertEquals("Europe/London", edited.dueTimezone)
    }
  }

  private fun verifyBoth(test: (DavxTasks, DavxProviderFixture) -> Unit) {
    for (provider in DavxProvider.entries) {
      DavxProviderFixture(provider).use { fixture ->
        test(DavxTasks(ContentResolver.wrap(fixture), provider), fixture)
      }
    }
  }
}

/** A SQLite-backed fake for the observable contracts of the two providers. */
private class DavxProviderFixture(private val provider: DavxProvider) : ContentProvider(), AutoCloseable {
  private val jtx = provider == DavxProvider.Jtx
  private val db = SQLiteDatabase.create(null)
  var failReads = false
  var beforeWrite: (() -> Unit)? = null

  init {
    db.execSQL("""
      CREATE TABLE lists (
        _id INTEGER PRIMARY KEY, account_name TEXT, account_type TEXT, list_name TEXT,
        list_access_level INTEGER, list_color INTEGER, sync_enabled INTEGER,
        accountname TEXT, accounttype TEXT, displayname TEXT, readonly INTEGER,
        color INTEGER, supportsVTODO INTEGER
      )
    """.trimIndent())
    db.execSQL("""
      CREATE TABLE tasks (
        _id INTEGER PRIMARY KEY AUTOINCREMENT,
        list_id INTEGER, collectionId INTEGER, account_name TEXT DEFAULT 'work',
        account_type TEXT DEFAULT 'bitfire.at.davdroid',
        component TEXT, recurid TEXT, uid TEXT, _uid TEXT, version INTEGER DEFAULT 1, created INTEGER DEFAULT 0,
        sequence INTEGER DEFAULT 0, lastmodified INTEGER DEFAULT 0, etag TEXT,
        original_instance_id INTEGER, original_instance_sync_id TEXT,
        title TEXT, summary TEXT, description TEXT, priority INTEGER, due INTEGER, duration TEXT,
        location TEXT, dtstart INTEGER, rrule TEXT, completed INTEGER, status TEXT,
        percent_complete INTEGER, percent INTEGER, completedtimezone TEXT, tz TEXT, is_allday INTEGER DEFAULT 0,
        dtstarttimezone TEXT, duetimezone TEXT, deleted INTEGER DEFAULT 0, _deleted INTEGER DEFAULT 0, dirty INTEGER
      )
    """.trimIndent())
    list(1, "work", DAVX_ACCOUNT, writable = true)
    list(2, "personal", "org.dmfs.account.LOCAL", writable = true)
    list(3, "work", DAVX_ACCOUNT, writable = false)
  }

  override fun onCreate() = true

  override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
    selectionArgs: Array<out String>?, sortOrder: String?): Cursor? {
    if (failReads) return null
    val filter = filter(uri, selection, selectionArgs)
    return db.query(table(uri), projection, filter.first, filter.second, null, null, sortOrder)
  }

  override fun insert(uri: Uri, values: ContentValues?): Uri {
    val id = db.insertOrThrow(table(uri), null, values)
    return ContentUris.withAppendedId(uri, id)
  }

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int {
    race()
    val filter = filter(uri, selection, selectionArgs)
    val count = db.update(table(uri), values, filter.first, filter.second)
    if (jtx) return 1 // jtx reports 1 even after a guarded update matches no rows.
    if (count == 1) db.execSQL("UPDATE tasks SET version=version+1 WHERE _id=?", arrayOf(uri.lastPathSegment))
    return count
  }

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int {
    race()
    val filter = filter(uri, selection, selectionArgs)
    return db.update(table(uri), ContentValues().apply { put("_deleted", 1) }, filter.first, filter.second)
  }

  override fun getType(uri: Uri): String? = null

  override fun close() { db.close() }

  fun setLocation(id: String, location: String) {
    db.execSQL("UPDATE tasks SET location=?, version=version+1, sequence=sequence+1 WHERE _id=?", arrayOf(location, id))
  }

  fun editNotes(id: String, notes: String) {
    db.execSQL("UPDATE tasks SET description=?, version=version+1, sequence=sequence+1 WHERE _id=?", arrayOf(notes, id))
  }

  fun location(id: String): String? = db.rawQuery("SELECT location FROM tasks WHERE _id=?", arrayOf(id))
    .use { if (it.moveToFirst()) it.getString(0) else null }

  private fun list(id: Int, name: String, type: String, writable: Boolean) {
    db.execSQL("INSERT INTO lists VALUES (?, ?, ?, 'List', ?, NULL, 1, ?, ?, 'List', ?, NULL, 1)",
      arrayOf<Any>(id, name, type, if (writable) 700 else 200, name, type, if (writable) 0 else 1))
  }

  private fun race() {
    val operation = beforeWrite
    beforeWrite = null
    operation?.invoke()
  }

  private fun table(uri: Uri): String = when (uri.pathSegments.first()) {
    "tasklists", "collection" -> "lists"
    else -> "tasks"
  }

  private fun filter(uri: Uri, selection: String?, args: Array<out String>?): Pair<String, Array<String>> {
    val id = uri.pathSegments.getOrNull(1)
    val fragments = mutableListOf(selection ?: "1=1")
    val arguments = args?.toMutableList() ?: mutableListOf()
    if (id != null) {
      fragments.add("_id=?")
      arguments.add(id)
    }
    if (jtx && table(uri) == "lists") {
      fragments.add("accountname=? AND accounttype=?")
      arguments.add(requireNotNull(uri.getQueryParameter("account_name")))
      arguments.add(requireNotNull(uri.getQueryParameter("account_type")))
    }
    return fragments.joinToString(" AND ") to arguments.toTypedArray()
  }
}
