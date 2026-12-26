package app.taskies

import android.database.sqlite.SQLiteDatabase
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
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The background sync with the app's own web build, against a small Taskies server. */
@RunWith(AndroidJUnit4::class)
class SyncWorkerTest {
  private val context = InstrumentationRegistry.getInstrumentation().targetContext
  private val data = context.dataDir.absolutePath
  private val fixture = InstrumentationRegistry.getInstrumentation().context.assets
    .open("sync-worker.json").bufferedReader().use { JSONObject(it.readText()) }
  private val server = Server(fixture)

  @Before
  fun connectAnAccount() {
    System.loadLibrary("taskies_apk")
    for (suffix in listOf("", "-wal", "-shm")) File(data, "$STORE$suffix").delete()
    WidgetData.takePending(context)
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
    assertEquals(fixture.getJSONObject("keys").getString("kid"), envelope.getString("kid"))
    assertTrue(envelope.getString("sealed").isNotBlank())
    assertFalse(envelope.has("completedAt"))
    assertFalse(envelope.has("title"))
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
    private var seq = 2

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
      val route = line().split(' ')[1]
      var length = 0
      while (true) {
        val header = line().ifEmpty { break }
        if (header.startsWith("content-length:", ignoreCase = true)) {
          length = header.substringAfter(':').trim().toInt()
        }
      }
      val body = ByteArray(length)
      java.io.DataInputStream(input).readFully(body)
      fun data(value: JSONObject) = JSONObject().put("data", value).toString()
      val response = when (route) {
        "/api/auth/me" -> data(JSONObject().put("id", fixture.getString("account")))
        "/api/auth/vault" -> data(fixture.getJSONObject("header"))
        "/api/auth/vault/retired" -> JSONObject().put("items", fixture.getJSONArray("retired")).toString()
        "/api/auth/sharing" -> data(fixture.getJSONObject("sharing"))
        "/api/auth/sharing/groups" -> """{"items":[]}"""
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
        pull.put(record("tasks", "water", seq, latest?.getJSONObject("data") ?: fixture.getJSONObject("water"),
          latest?.getLong("updatedAt") ?: 1000L))
      }
      return JSONObject().put("cursor", seq).put("accepted", accepted).put("rejected", JSONArray())
        .put("pull", pull).put("more", false).put("shares", JSONArray()).toString()
    }

    private fun record(kind: String, id: String, seq: Int, data: JSONObject, updatedAt: Long = 1000L) =
      JSONObject().put("kind", kind).put("id", id).put("seq", seq).put("updatedAt", updatedAt).put("data", data)
  }

  private companion object {
    const val STORE = "taskies.sqlite3"
  }
}
