package app.taskies

import android.content.Context
import android.util.AtomicFile
import app.tauri.annotation.InvokeArg
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

@InvokeArg
class QueueAckArgs {
  lateinit var ids: List<String>
}

internal fun writeAtomic(file: AtomicFile, text: String) {
  val stream = file.startWrite()
  try {
    stream.write(text.toByteArray(Charsets.UTF_8))
    file.finishWrite(stream)
  } catch (error: Exception) {
    file.failWrite(stream)
    throw error
  }
}

/** Call within the owning widget or reminder lock. */
internal class ActionQueue(context: Context, name: String) {
  private val file = AtomicFile(File(context.filesDir, name))

  fun read(): JSONArray = try {
    JSONArray(file.readFully().toString(Charsets.UTF_8))
  } catch (_: FileNotFoundException) {
    JSONArray()
  }

  fun checkpoint(items: JSONArray): JSONArray {
    var changed = false
    for (index in 0 until items.length()) {
      val item = items.optJSONObject(index) ?: continue
      if (item.optString("id").isNotEmpty()) continue
      item.put("id", UUID.randomUUID().toString())
      changed = true
    }
    if (changed) write(items)
    return items
  }

  fun append(items: JSONArray, item: JSONObject) {
    item.put("id", UUID.randomUUID().toString())
    write(items.put(item))
  }

  fun acknowledge(items: JSONArray, ids: Set<String>) {
    if (ids.isEmpty()) return
    val remaining = JSONArray()
    for (index in 0 until items.length()) {
      val id = items.optJSONObject(index)?.optString("id")
      if (id == null || id !in ids) remaining.put(items.get(index))
    }
    if (remaining.length() != items.length()) write(remaining)
  }

  private fun write(items: JSONArray) {
    val text = items.toString()
    writeAtomic(file, text)
    if (file.readFully().toString(Charsets.UTF_8) != text) throw IOException("Action queue write failed")
  }
}
