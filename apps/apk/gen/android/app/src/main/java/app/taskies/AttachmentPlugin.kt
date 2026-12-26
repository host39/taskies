package app.taskies

import android.app.Activity
import android.content.Intent
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

/** Android registers providers by component class, so attachments need their own class. */
class AttachmentFileProvider : FileProvider()

@InvokeArg
class AttachmentArgs {
    lateinit var path: String
}

@TauriPlugin
class AttachmentPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun view(invoke: Invoke) {
        try {
            val file = File(invoke.parseArgs(AttachmentArgs::class.java).path)
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.attachments", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, activity.contentResolver.getType(uri) ?: "application/octet-stream")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(Intent.createChooser(intent, null))
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("No system application could open this attachment.")
        }
    }
}
