package app.taskies

import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import java.util.TimeZone

internal const val DAVX_ACCOUNT = "bitfire.at.davdroid"

internal enum class DavxProvider(
  val key: String,
  val title: String,
  val authority: String,
  val packageName: String,
  val minimumVersion: Long,
  val permissions: List<String>,
) {
  OpenTasks(
    "opentasks", "OpenTasks", "org.dmfs.tasks", "org.dmfs.tasks", 103,
    listOf("org.dmfs.permission.READ_TASKS", "org.dmfs.permission.WRITE_TASKS"),
  ),
  Jtx(
    "jtx", "jtx Board", "at.techbee.jtx.provider", "at.techbee.jtx", 217020009,
    listOf("at.techbee.jtx.permission.READ", "at.techbee.jtx.permission.WRITE"),
  ),
}

internal class DavxProblem(message: String) : Exception(message)

internal data class DavxList(
  val id: String,
  val account: String,
  val name: String,
  val writable: Boolean,
  val color: Int?,
)

internal data class DavxTask(
  val id: String,
  val uid: String?,
  val revision: String,
  val title: String,
  val notes: String?,
  val priority: Int,
  val start: Long?,
  val due: Long?,
  val allDay: Boolean,
  val timezone: String?,
  val completed: Long?,
  val recurrence: String?,
  val startAllDay: Boolean?,
  val dueAllDay: Boolean?,
  val startTimezone: String?,
  val dueTimezone: String?,
)

internal data class DavxWrite(val id: String?, val conflict: Boolean = false)

/** Use the provider's public contract and never write outside a selected DAVx⁵ list. */
internal class DavxTasks(private val resolver: ContentResolver, private val provider: DavxProvider) {
  private val jtx = provider == DavxProvider.Jtx
  private val listPath = if (jtx) "collection" else "tasklists"
  private val taskPath = if (jtx) "icalobject" else "tasks"
  private val listKey = if (jtx) "collectionId" else "list_id"
  private val titleKey = if (jtx) "summary" else "title"
  private val uidKey = if (jtx) "uid" else "_uid"
  private val scope = if (jtx) {
    "collectionId=? AND component='VTODO' AND recurid IS NULL"
  } else {
    "list_id=? AND account_type=? AND account_name=? AND original_instance_id IS NULL AND original_instance_sync_id IS NULL"
  }
  private val live = if (jtx) "deleted=0" else "_deleted=0"
  private val versionKeys = if (jtx) arrayOf("sequence", "lastmodified", "etag", "uid")
    else arrayOf("version", "_uid", "created")

  fun lists(account: String?, id: String? = null): List<DavxList> {
    if (jtx && account.isNullOrBlank()) throw DavxProblem("Choose a DAVx⁵ account first.")
    val projection = if (jtx) {
      arrayOf("_id", "accountname", "displayname", "readonly", "color")
    } else {
      arrayOf("_id", "account_name", "list_name", "list_access_level", "list_color")
    }
    val listSelection = if (jtx) "supportsVTODO=1" else
      "account_type=? AND sync_enabled=1" + if (account == null) "" else " AND account_name=?"
    val selection = listSelection + if (id == null) "" else " AND _id=?"
    val args = (if (jtx) listOfNotNull(id) else listOfNotNull(DAVX_ACCOUNT, account, id)).toTypedArray()
    return query(uri(listPath, account), projection, selection, args) {
      DavxList(
        id = getLong(0).toString(),
        account = getString(1),
        name = getString(2) ?: "Task List",
        writable = if (jtx) getInt(3) == 0 else getInt(3) >= 700,
        color = if (isNull(4)) null else getInt(4),
      )
    }
  }

  fun tasks(account: String, list: String): List<DavxTask> {
    requireList(account, list)
    val snapshot = rows(account, list).map { it.task }
    // A provider can remove a collection while returning no rows for it.
    requireList(account, list)
    return snapshot
  }

  fun write(
    account: String,
    list: String,
    id: String?,
    revision: String?,
    patch: Map<String, Any?>?,
    token: String?,
  ): DavxWrite {
    if (!requireList(account, list).writable) throw DavxProblem("This DAVx⁵ list is read-only.")
    val tasks = uri(taskPath, account)
    if (id == null) {
      if (patch == null || patch["title"] !is String || token == null || !TOKEN.matches(token)) {
        throw DavxProblem("A new task needs a title and an identifier.")
      }
      return DavxWrite(insert(tasks, account, list, patch, token))
    }
    val rowId = parseId(id)
    if (revision.isNullOrBlank()) throw DavxProblem("Sync the task again before editing it.")
    val current = rows(account, list, rowId).singleOrNull()
      ?: return DavxWrite(id, conflict = patch != null)
    if (current.task.revision != revision) return DavxWrite(id, conflict = true)

    val selection = scope + " AND " + live + " AND " +
      versionKeys.zip(current.version).joinToString(" AND ") { (key, value) ->
        if (value == null) "$key IS NULL" else "$key=?"
      }
    val args = scopeArgs(account, list) + current.version.filterNotNull().toTypedArray()
    val item = ContentUris.withAppendedId(tasks, rowId)
    if (patch == null && !jtx) {
      return DavxWrite(id, conflict = resolver.delete(item, selection, args) != 1)
    }

    val changes = values(patch ?: emptyMap(), current.task)
    if (patch != null && changes.size() == 0) return DavxWrite(id)
    if (!jtx) return DavxWrite(id, conflict = resolver.update(item, changes, selection, args) != 1)
    if (patch?.keys?.any { it in DATE_KEYS } == true &&
      !changes.containsKey("rrule") && current.task.recurrence != null
    ) {
      // jtx rebuilds the stored occurrences when the update includes a recurrence column.
      changes.put("rrule", current.task.recurrence)
    }

    // The sync provider reports a constant update count. Verify the guarded update by its
    // sequence, timestamp and edited columns. Deletion is a tombstone for DAVx⁵ to upload.
    val writtenAt = maxOf(System.currentTimeMillis(), (current.version[1]?.toLong() ?: 0) + 1)
    val sequence = (current.version[0]?.toLong() ?: 0) + 1
    changes.put("dirty", 1)
    changes.put("sequence", sequence)
    changes.put("lastmodified", writtenAt)
    if (patch == null) changes.put("deleted", 1)
    resolver.update(item, changes, selection, args)
    val after = rows(account, list, rowId, includeDeleted = true).singleOrNull()
    val changed = after?.version?.take(2) == listOf(sequence.toString(), writtenAt.toString())
    val matching = after != null && changes.valueSet().all { (key, value) ->
      when (key) {
        "dirty", "sequence", "lastmodified" -> true
        else -> after.raw[key] == value?.toString()
      }
    }
    return DavxWrite(id, conflict = !(changed && matching))
  }

  private fun insert(
    tasks: Uri,
    account: String,
    list: String,
    patch: Map<String, Any?>,
    token: String,
  ): String {
    val values = values(patch, null)
    values.put(listKey, parseId(list))
    // The provider accepts UID on insert. DAVx⁵ preserves it in CalDAV, so a retry
    // can recover the same row after an interrupted acknowledgement.
    val existing = rows(account, list, includeDeleted = true, where = "$uidKey=?", args = arrayOf(token))
    if (existing.isNotEmpty()) return existing.single().task.id
    values.put(uidKey, token)
    if (jtx) {
      values.put("component", "VTODO")
      values.put("dirty", 1)
    }
    return insertId(resolver.insert(tasks, values))
  }

  private fun values(patch: Map<String, Any?>, current: DavxTask?): ContentValues {
    val values = ContentValues()
    for ((key, value) in patch) {
      when (key) {
        "title" -> {
          val title = value as? String ?: throw DavxProblem("Enter a task title.")
          if (title.isBlank()) throw DavxProblem("Enter a task title.")
          values.put(titleKey, title)
        }
        "notes" -> values.put("description", textField(value))
        "priority" -> {
          val priority = numberField(value)
          if (priority == null || priority !in 0..9) throw DavxProblem("The task priority is invalid.")
          values.put("priority", priority.toInt())
        }
        "start" -> values.put("dtstart", numberField(value))
        "due" -> {
          values.put("due", numberField(value))
          // A user-entered due date replaces an iCalendar duration.
          if (value != null) values.putNull("duration")
        }
        "completed" -> {
          val completed = numberField(value)
          values.put("completed", completed)
          if (jtx) {
            values.put("status", if (completed == null) "NEEDS-ACTION" else "COMPLETED")
            values.put("percent", if (completed == null) null else 100)
            values.put("completedtimezone", if (completed == null) null else "UTC")
          } else {
            values.put("status", if (completed == null) 0 else 2)
            values.put("percent_complete", if (completed == null) 0 else 100)
          }
        }
        "recurrence" -> values.put("rrule", textField(value))
        "allDay", "timezone", "startAllDay", "dueAllDay", "startTimezone", "dueTimezone" -> Unit
        else -> throw DavxProblem("This task field is not supported by the Android provider.")
      }
    }
    if (patch.keys.any { it in DATE_KEYS }) {
      val allDay = if ("allDay" in patch) patch["allDay"] as? Boolean
        ?: throw DavxProblem("The task date type is invalid.") else current?.allDay ?: false
      val timezone = if ("timezone" in patch) textField(patch["timezone"]) else current?.timezone
      if (jtx) {
        val changedType = "allDay" in patch || "timezone" in patch
        val start = if ("start" in patch) numberField(patch["start"]) else current?.start
        val due = if ("due" in patch) numberField(patch["due"]) else current?.due
        val startZone = zone(patch, "start", changedType, allDay, timezone, current?.startAllDay, current?.startTimezone)
        val dueZone = zone(patch, "due", changedType, allDay, timezone, current?.dueAllDay, current?.dueTimezone)
        if (changedType || patch.keys.any { it.startsWith("start") }) {
          values.put("dtstarttimezone", if (start == null) null else startZone)
        }
        if (changedType || patch.keys.any { it.startsWith("due") }) {
          values.put("duetimezone", if (due == null) null else dueZone)
        }
      } else {
        if ("allDay" in patch) values.put("is_allday", allDay)
        if ("timezone" in patch) values.put("tz", timezone ?: TimeZone.getDefault().id)
      }
    }
    return values
  }

  private fun zone(
    patch: Map<String, Any?>,
    field: String,
    sharedChanged: Boolean,
    allDay: Boolean,
    timezone: String?,
    currentAllDay: Boolean?,
    currentZone: String?,
  ): String? {
    val dayKey = field + "AllDay"
    val zoneKey = field + "Timezone"
    val dateAllDay = if (dayKey in patch) patch[dayKey] as? Boolean
      ?: throw DavxProblem("The task date type is invalid.")
    else if (sharedChanged || currentAllDay == null) allDay else currentAllDay
    val dateZone = if (zoneKey in patch) textField(patch[zoneKey])
      else if (sharedChanged || currentAllDay == null) timezone else currentZone
    return if (dateAllDay) "ALLDAY" else dateZone
  }

  private data class Row(val task: DavxTask, val version: List<String?>, val raw: Map<String, String?>)

  private fun rows(
    account: String,
    list: String,
    id: Long? = null,
    includeDeleted: Boolean = false,
    where: String = "1=1",
    args: Array<String> = emptyArray(),
  ): List<Row> {
    val base = uri(taskPath, account, readDeleted = includeDeleted)
    val tasks = if (id == null) base else ContentUris.withAppendedId(base, id)
    val projection = arrayOf(
      "_id", uidKey, titleKey, "description", "priority", "dtstart", "due", "completed", "rrule",
    ) + versionKeys + if (jtx) {
      arrayOf("status", "percent", "completedtimezone", "dtstarttimezone", "duetimezone", "duration", "deleted")
    } else {
      arrayOf("is_allday", "tz")
    }
    val selection = "$scope AND ($where)" + if (includeDeleted) "" else " AND $live"
    return query(tasks, projection.distinct().toTypedArray(), selection, scopeArgs(account, list) + args) {
      val version = versionKeys.map { field(it) }
      val start = number("dtstart")
      val due = number("due")
      val startZone = if (jtx) field("dtstarttimezone") else null
      val dueZone = if (jtx) field("duetimezone") else null
      val zone = if (jtx) (if (due == null) startZone else dueZone) else field("tz")
      val allDay = if (jtx) zone == "ALLDAY" else number("is_allday") == 1L
      Row(
        DavxTask(
          id = getLong(0).toString(),
          uid = field(uidKey),
          revision = version.joinToString("") { if (it == null) "-:" else "${it.length}:$it" },
          title = field(titleKey) ?: "",
          notes = field("description"),
          priority = number("priority")?.toInt() ?: 0,
          start = start,
          due = due,
          allDay = allDay,
          timezone = if (allDay) null else zone,
          completed = number("completed"),
          recurrence = field("rrule"),
          startAllDay = if (jtx && start != null) startZone == "ALLDAY" else null,
          dueAllDay = if (jtx && due != null) dueZone == "ALLDAY" else null,
          startTimezone = startZone?.takeUnless { it == "ALLDAY" },
          dueTimezone = dueZone?.takeUnless { it == "ALLDAY" },
        ),
        version,
        if (jtx && id != null && includeDeleted) columnNames.associateWith { field(it) } else emptyMap(),
      )
    }
  }

  private fun scopeArgs(account: String, list: String): Array<String> =
    if (jtx) arrayOf(list) else arrayOf(list, DAVX_ACCOUNT, account)

  private fun requireList(account: String, list: String): DavxList {
    if (account.isBlank()) throw DavxProblem("Choose a DAVx⁵ account first.")
    parseId(list)
    return lists(account, list).singleOrNull()?.takeIf { it.account == account }
      ?: throw DavxProblem("The DAVx⁵ list is unavailable. Check that this list is enabled in DAVx⁵.")
  }

  private fun uri(path: String, account: String?, readDeleted: Boolean = false): Uri =
    Uri.Builder().scheme("content").authority(provider.authority).appendPath(path).apply {
      if (account != null) appendQueryParameter("account_name", account)
      appendQueryParameter("account_type", DAVX_ACCOUNT)
      if (jtx || readDeleted) appendQueryParameter("caller_is_syncadapter", "true")
    }.build()

  private fun <T> query(
    uri: Uri,
    projection: Array<String>,
    selection: String,
    args: Array<String>,
    read: Cursor.() -> T,
  ): List<T> {
    val cursor = resolver.query(uri, projection, selection, args, null)
      ?: throw DavxProblem("The Android task provider did not return a result.")
    return cursor.use {
      buildList {
        while (cursor.moveToNext()) {
          if (size == MAX_ROWS) throw DavxProblem("This list exceeds the Android sync limit.")
          add(cursor.read())
        }
      }
    }
  }

  private fun insertId(uri: Uri?): String {
    val id = uri?.let(ContentUris::parseId)
    return if (id != null && id > 0L) id.toString()
    else throw DavxProblem("The Android task provider could not create the task.")
  }

  private fun Cursor.field(name: String): String? = getString(getColumnIndexOrThrow(name))
  private fun Cursor.number(name: String): Long? = field(name)?.toLongOrNull()
  private fun parseId(id: String): Long = id.toLongOrNull()?.takeIf { it > 0 && it.toString() == id }
    ?: throw DavxProblem("The Android task identifier is invalid.")
  private fun textField(value: Any?): String? = if (value == null || value is String) value as String?
    else throw DavxProblem("The task text is invalid.")
  private fun numberField(value: Any?): Long? = when (value) {
    null -> null
    is Int -> value.toLong()
    is Long -> value
    else -> throw DavxProblem("The task number is invalid.")
  }

  private companion object {
    val TOKEN = Regex("[a-zA-Z0-9_-]{1,128}")
    const val MAX_ROWS = 50_000
    val DATE_KEYS = setOf("allDay", "timezone", "start", "due", "startAllDay", "dueAllDay", "startTimezone", "dueTimezone")
  }
}
