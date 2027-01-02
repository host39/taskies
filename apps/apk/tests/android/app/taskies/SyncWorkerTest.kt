package app.taskies

import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The background sync with the app's own web build, against a small Taskies server. */
@RunWith(AndroidJUnit4::class)
class SyncWorkerTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val data = context.dataDir.absolutePath
  private val fixture = InstrumentationRegistry.getInstrumentation().context.assets
    .open("sync-worker.json").bufferedReader().use { JSONObject(it.readText()) }
  private val server = Server(fixture)

  @Before
  fun connectAnAccount() {
    System.loadLibrary("taskies_apk")
    for (suffix in listOf("", "-wal", "-shm")) File(data, "$STORE$suffix").delete()
    File(context.filesDir, "widget-pending.json").delete()
    assertEquals("no-accounts", SyncNative.open(data))
    SQLiteDatabase.openDatabase(File(data, STORE).path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
      val account = JSONObject()
        .put("id", "server").put("kind", "taskies").put("name", "Server").put("url", server.url)
        .put("username", "").put("state", JSONObject()).put("order", 0)
        .put("createdAt", 1).put("updatedAt", 1)
      val insert = "INSERT INTO records (kind, id, value) VALUES (?, 'server', ?)"
      store.execSQL(insert, arrayOf("accounts", account.toString()))
      store.execSQL(insert, arrayOf("secrets", """{"id":"server","secret":"token"}"""))
    }
  }

  @After
  fun stop() {
    SyncNative.close()
    server.close()
  }

  @Test
  fun bringsInChangesAndSendsWhatWasTickedOnAWidget() = withAccountKey {
    sync()
    val list = WidgetData.lists(context).orEmpty().single { it.name == "Garden" }
    assertEquals(listOf("Water the plants"), list.tasks.map { it.title })
    assertTrue(server.pushed.isEmpty())

    WidgetData.queue(context, "water")
    sync()
    val task = server.pushed.single()
    assertEquals("water", task.getString("id"))
    assertEquals("tasks", task.getString("kind"))
    val envelope = task.getJSONObject("data")
    assertEquals("garden", envelope.getString("list"))
    assertEquals(fixture.getJSONObject("water").getString("group"), envelope.getString("group"))
    val shared = envelope.getJSONObject("shared")
    assertEquals(fixture.getString("listKid"), shared.getString("kid"))
    assertTrue(shared.getString("sealed").isNotBlank())
    assertFalse(envelope.has("completedAt"))
    assertFalse(envelope.has("title"))
    assertFalse(shared.has("completedAt"))
    assertFalse(shared.has("title"))
    assertTrue(WidgetData.pending(context).isEmpty())
    assertEquals(0, WidgetData.lists(context).orEmpty().single { it.name == "Garden" }.total)

    // Start with an empty local store so only the accepted ciphertext can restore the tick.
    connectAnAccount()
    sync()
    SQLiteDatabase.openDatabase(File(data, STORE).path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT value FROM records WHERE kind='tasks' AND id='water'", null).use { rows ->
        assertTrue(rows.moveToFirst())
        val restored = JSONObject(rows.getString(0))
        assertEquals("Water the plants", restored.getString("title"))
        assertTrue(restored.getLong("completedAt") > 0)
      }
    }
    assertEquals(1, server.pushed.size)
  }

  @Test
  fun twoRunsAtOnceSendAChangeOnce() = withAccountKey {
    sync()
    WidgetData.queue(context, "water")
    val runs = listOf(start(), start())
    runs.forEach(::finish)
    assertEquals("water", server.pushed.single().getString("id"))
    assertTrue(WidgetData.pending(context).isEmpty())
  }

  @Test
  fun opensRemoteEncryptedAttachmentInTaskDetails() {
    // Launching MainActivity changes process-wide worker state. Run this method in its own process.
    assumeTrue(InstrumentationRegistry.getArguments().getString("taskiesEncryptedPreview") == "true")
    var stage = "background sync"
    var afterSync = -1
    var beforePreview = -1
    try {
      withAccountKey {
        server.enableAttachment()
        sync()
        assertSyncedPreviewMetadata()
        val plaintext = fixture.getJSONObject("preview").getString("text")
        assertPreviewNotStored(plaintext)
        // Sync may probe the sealed file in its completed key-repair pass. Only the
        // additional authenticated request for the explicit preview is asserted here.
        afterSync = server.attachmentGets.get()

        stage = "open synced task"
        val app = ForegroundTask("water")
        val task = "document.querySelector('dialog.task-sheet[open]')"
        val previewButton = "($task)?.querySelector('button[aria-label=\"Preview $PREVIEW_NAME\"]')"
        val preview = "document.querySelector('dialog[open][aria-label=\"Preview $PREVIEW_NAME\"]')"
        val text = "($preview)?.querySelector('textarea[aria-label=\"Attachment Text\"]')"
        val expected = JSONObject.quote(plaintext)
        val activity = instrumentation.startActivitySync(WidgetData.open(context, app.route))
        try {
          app.until("synced Task Details and attachment settled", """
            Boolean($previewButton) && ($preview) === null &&
              ($task).getAnimations().every(animation => !animation.pending && animation.playState !== 'running')
          """)
          assertPreviewNotStored(plaintext)
          beforePreview = server.attachmentGets.get()

          stage = "open encrypted preview"
          app.tap(previewButton, "open encrypted attachment")
          app.until("remote attachment plaintext displayed read only", "($text)?.readOnly === true && ($text).value === $expected")
          assertTrue("Opening the remote preview must request the sealed attachment again",
            server.attachmentGets.get() > beforePreview)
          assertPreviewNotStored(plaintext)

          stage = "close encrypted preview"
          app.tap("($preview)?.querySelector('[aria-label=\"Close Preview\"]')", "close encrypted attachment")
          app.until("encrypted attachment preview closed", "($preview) === null && Boolean($task)")
          assertPreviewNotStored(plaintext)
        } finally {
          instrumentation.runOnMainSync { activity.finish() }
        }
      }
    } catch (failure: Throwable) {
      if (failure !is AssertionError && failure !is Exception) throw failure
      throw AssertionError(
        "Encrypted attachment preview failed at $stage " +
          "(after sync $afterSync, before preview $beforePreview, authenticated GETs ${server.attachmentGets.get()})",
        failure,
      )
    }
  }

  private fun assertSyncedPreviewMetadata() {
    SQLiteDatabase.openDatabase(File(data, STORE).path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT value FROM records WHERE kind = 'attachments' AND id = ?", arrayOf(PREVIEW_ID)).use { rows ->
        assertTrue("The background sync should persist the decrypted attachment metadata", rows.moveToFirst())
        val attachment = JSONObject(rows.getString(0))
        assertEquals("water", attachment.getString("taskId"))
        assertEquals(PREVIEW_NAME, attachment.getString("name"))
      }
    }
  }

  private fun assertPreviewNotStored(plaintext: String) {
    SQLiteDatabase.openDatabase(File(data, STORE).path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT 1 FROM blobs WHERE id = ?", arrayOf(PREVIEW_ID)).use { rows ->
        assertFalse("An in-app preview should not persist the attachment bytes", rows.moveToFirst())
      }
      store.rawQuery("SELECT 1 FROM records WHERE instr(value, ?) > 0 LIMIT 1", arrayOf(plaintext)).use { rows ->
        assertFalse("An in-app preview should not persist the plaintext in a record", rows.moveToFirst())
      }
    }
    val staged = File(context.cacheDir, "opened-attachments")
    assertFalse("An in-app preview should not stage a file for system handoff", staged.walkTopDown().any { it.isFile })
  }

  private fun record(kind: String, id: String): String? =
    SQLiteDatabase.openDatabase(File(data, STORE).path, null, SQLiteDatabase.OPEN_READONLY).use { store ->
      store.rawQuery("SELECT value FROM records WHERE kind=? AND id=?", arrayOf(kind, id)).use { rows ->
        if (rows.moveToFirst()) rows.getString(0) else null
      }
    }

  private fun assertSuccessfulWrite(change: String) {
    val response = SyncNative.invoke("store_write", change)
    assertTrue("The background store write should succeed", response.startsWith("+"))
    val revision = response.substring(1).toLong()
    val saved = requireNotNull(record("meta", "device-store-revision"))
    assertEquals(revision, JSONObject(saved).getLong("seq"))
  }

  @Test
  fun keepsPrivateCredentials() {
    val update = """{"change":{"secrets":{"put":[{"id":"server","secret":"renewed"}]}}}"""
    for (expected in listOf("token", "renewed")) {
      assertEquals("ready", SyncNative.open(data))
      val response = SyncNative.invoke("store_load_device", "{}")
      assertTrue(response.startsWith("+"))
      val device = JSONObject(response.substring(1))
      assertFalse(device.getBoolean("credentialsLocked"))
      assertEquals(expected, device.getJSONArray("secrets").getJSONObject(0).getString("secret"))
      if (expected == "token") assertSuccessfulWrite(update)
      SyncNative.close()
      assertEquals("""{"id":"server","secret":"renewed"}""", record("secrets", "server"))
      assertNull(record("device", "secret-key"))
    }
  }

  @Test
  fun refusesMarkedCredentials() {
    // Even a readable old row must stay inaccessible if a protected store marker exists.
    SQLiteDatabase.openDatabase(File(data, STORE).path, null, SQLiteDatabase.OPEN_READWRITE).use { store ->
      store.execSQL("INSERT INTO records VALUES('device','secret-key','protected')")
    }
    assertEquals("ready", SyncNative.open(data))
    val response = SyncNative.invoke("store_load_device", "{}")
    assertTrue(response.startsWith("+"))
    val device = JSONObject(response.substring(1))
    assertTrue(device.getBoolean("credentialsLocked"))
    assertTrue(device.getString("credentialsMessage").contains("This Android version"))
    assertFalse(device.has("secrets"))
    assertEquals("server", device.getJSONArray("accounts").getJSONObject(0).getString("id"))
    val replace = """{"change":{"secrets":{"put":[{"id":"server","secret":"renewed"}]}}}"""
    val remove = """{"change":{"accounts":{"delete":["server"]},"secrets":{"delete":["server"]}}}"""
    val local = """{"change":{"tasks":{"put":[{"id":"local"}]}}}"""
    assertTrue(SyncNative.invoke("store_write", replace).startsWith("-"))
    assertTrue(SyncNative.invoke("store_write", remove).startsWith("-"))
    assertSuccessfulWrite(local)
    SyncNative.close()
    assertEquals("""{"id":"server","secret":"token"}""", record("secrets", "server"))
    assertEquals("protected", record("device", "secret-key"))
    assertNotNull(record("accounts", "server"))
    assertNotNull(record("tasks", "local"))
  }

  @Test
  fun keepsEncryptionKeysWithoutAnActivity() {
    SyncNative.keys(context)
    assertEquals("ready", SyncNative.open(data))
    val entry = """{"entry":"${server.url}|server","key":"secret"}"""
    assertEquals("+null", SyncNative.invoke("key_save", entry))
    assertEquals("+\"secret\"", SyncNative.invoke("key_load", entry))
    assertEquals("+null", SyncNative.invoke("key_remove", entry))
    assertEquals("+null", SyncNative.invoke("key_load", entry))
  }

  @Test
  fun refusesCommandsAfterTheRun() {
    assertEquals("ready", SyncNative.open(data))
    SyncNative.close()
    assertTrue(SyncNative.invoke("store_load", "{}").startsWith("-"))
  }

  private fun withAccountKey(run: () -> Unit) {
    val entry = JSONObject().put("entry", "${server.url}|server")
    fun keyCommand(command: String) {
      SyncNative.keys(context)
      assertEquals("ready", SyncNative.open(data))
      try {
        assertEquals("+null", SyncNative.invoke(command, entry.toString()))
      } finally {
        SyncNative.close()
      }
    }
    entry.put("key", fixture.getJSONObject("keys").toString())
    keyCommand("key_save")
    try {
      run()
    } finally {
      entry.remove("key")
      keyCommand("key_remove")
    }
  }

  private fun sync() = finish(start())

  private fun start(): UUID {
    val request = OneTimeWorkRequestBuilder<SyncWorker>().build()
    WorkManager.getInstance(context).enqueue(request).result.get(10, TimeUnit.SECONDS)
    return request.id
  }

  private fun finish(run: UUID) {
    val work = WorkManager.getInstance(context)
    val end = System.currentTimeMillis() + 90_000
    while (work.getWorkInfoById(run).get()?.state != WorkInfo.State.SUCCEEDED) {
      assertTrue("The background sync did not finish.", System.currentTimeMillis() < end)
      Thread.sleep(200)
    }
  }

  /** Answers `POST /api/v1/sync` with one project and one task, then keeps what is pushed. */
  private class Server(private val fixture: JSONObject) {
    private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val url = "http://127.0.0.1:${socket.localPort}"
    val pushed = CopyOnWriteArrayList<JSONObject>()
    val attachmentGets = AtomicInteger(0)
    @Volatile private var seq = 2
    @Volatile private var includeAttachment = false

    fun enableAttachment() {
      seq = 3
      includeAttachment = true
    }

    init {
      thread(isDaemon = true) {
        while (!socket.isClosed) {
          try {
            answer()
          } catch (_: java.io.IOException) {
            // The test ended, or the client left.
          }
        }
      }
    }

    fun close() = socket.close()

    private fun answer() = socket.accept().use { connection ->
      val input = connection.getInputStream().buffered()
      fun line(): String = buildString {
        while (true) {
          val next = input.read()
          if (next < 0 || next == '\n'.code) break
          if (next != '\r'.code) append(next.toChar())
        }
      }
      val request = line().split(' ')
      if (request.size < 2) return@use
      val route = request[1]
      var length = 0
      var authorized = false
      while (true) {
        val header = line().ifEmpty { break }
        if (header.startsWith("content-length:", ignoreCase = true)) {
          length = header.substringAfter(':').trim().toInt()
        }
        if (header.startsWith("authorization:", ignoreCase = true)) {
          authorized = header.substringAfter(':').trim() == "Bearer token"
        }
      }
      val body = ByteArray(length)
      java.io.DataInputStream(input).readFully(body)
      if (includeAttachment && request[0] == "GET" && route == "/api/v1/attachments/$PREVIEW_ID" && authorized) {
        val sealed = Base64.decode(fixture.getJSONObject("preview").getString("file"), Base64.NO_WRAP)
        attachmentGets.incrementAndGet()
        connection.getOutputStream().apply {
          write(("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncache-control: private, no-store\r\n" +
            "content-length: ${sealed.size}\r\nconnection: close\r\n\r\n").toByteArray())
          write(sealed)
        }
        return@use
      }
      fun data(value: JSONObject) = JSONObject().put("data", value).toString()
      val response = when (route.substringBefore('?')) {
        "/api/auth/me" -> data(JSONObject().put("id", fixture.getString("account")))
        "/api/auth/vault" -> data(fixture.getJSONObject("header"))
        "/api/auth/vault/retired" -> {
          JSONObject().put("items", fixture.getJSONArray("retired")).toString()
        }
        "/api/auth/sharing" -> data(fixture.getJSONObject("sharing"))
        "/api/auth/sharing/groups" -> {
          val page = fixture.getJSONObject("groupPage")
          val since = Uri.parse(route).getQueryParameter("since")?.toIntOrNull()
          data(if (since == page.getInt("position")) JSONObject(page.toString()).put("groups", JSONArray()) else page)
        }
        "/api/v1/sync" -> sync(JSONObject(String(body)))
        else -> null
      }
      val text = response ?: """{"error":"Unknown route"}"""
      val status = if (response != null) "200 OK" else "404 Not Found"
      connection.getOutputStream().write(
        ("HTTP/1.1 $status\r\ncontent-type: application/json\r\n" +
          "content-length: ${text.toByteArray().size}\r\nconnection: close\r\n\r\n$text").toByteArray()
      )
    }

    private fun sync(request: JSONObject): String {
      val push = request.optJSONArray("push") ?: JSONArray()
      val accepted = JSONArray()
      for (index in 0 until push.length()) {
        val change = push.getJSONObject(index)
        pushed += change
        accepted.put(
          JSONObject().put("kind", change.getString("kind")).put("id", change.getString("id"))
            .put("seq", ++seq).put("revived", false)
        )
      }
      val pull = JSONArray()
      if (request.getInt("cursor") == 0) {
        val latest = pushed.lastOrNull { it.getString("kind") == "tasks" && it.getString("id") == "water" }
        pull.put(record("projects", "garden", 1, fixture.getJSONObject("garden")))
        pull.put(record("tasks", "water", if (includeAttachment && latest == null) 2 else seq,
          latest?.getJSONObject("data") ?: fixture.getJSONObject("water"),
          latest?.getLong("updatedAt") ?: 1000L))
        if (includeAttachment) {
          pull.put(record("attachments", PREVIEW_ID, 3, fixture.getJSONObject("preview").getJSONObject("attachment")))
        }
      }
      return JSONObject().put("cursor", seq).put("accepted", accepted).put("rejected", JSONArray())
        .put("pull", pull).put("more", false).put("shares", JSONArray()).toString()
    }

    private fun record(kind: String, id: String, seq: Int, data: JSONObject, updatedAt: Long = 1000L) =
      JSONObject().put("kind", kind).put("id", id).put("seq", seq).put("updatedAt", updatedAt).put("data", data)
  }

  private companion object {
    const val STORE = "taskies.sqlite3"
    const val PREVIEW_ID = "encrypted-preview-file"
    const val PREVIEW_NAME = "Encrypted Fixture.txt"
  }
}
