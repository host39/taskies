package app.taskies

import android.accounts.AccountManager
import android.app.Activity
import android.content.pm.PackageManager
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import androidx.core.content.pm.PackageInfoCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors

@InvokeArg
class DavxArgs {
  var provider: String = ""
  var account: String? = null
  var list: String? = null
  var id: String? = null
  var revision: String? = null
  var task: Map<String, Any?>? = null
  var token: String? = null
}

@TauriPlugin(permissions = [
  Permission(alias = "opentasks", strings = [
    "org.dmfs.permission.READ_TASKS", "org.dmfs.permission.WRITE_TASKS",
  ]),
  Permission(alias = "jtx", strings = [
    "at.techbee.jtx.permission.READ", "at.techbee.jtx.permission.WRITE",
  ]),
])
class DavxPlugin(private val activity: Activity) : Plugin(activity) {
  // Avoid simultaneous retry inserts from different calls and keep provider queries off the UI thread.
  private val worker = Executors.newSingleThreadExecutor()

  @Command
  fun providers(invoke: Invoke) {
    val installed = DavxProvider.entries.filter(::installed).map { provider ->
      mapOf("id" to provider.key, "name" to provider.title, "granted" to granted(provider))
    }
    invoke.resolveObject(mapOf("providers" to installed))
  }

  @Command
  fun permission(invoke: Invoke) {
    val provider = provider(invoke.parseArgs(DavxArgs::class.java))
    if (provider == null || !installed(provider)) {
      invoke.reject("Install the selected Android task provider first.", "ProviderUnavailable")
      return
    }
    if (granted(provider)) {
      invoke.resolve(JSObject().put("granted", true))
      return
    }
    activity.runOnUiThread {
      requestPermissionForAlias(provider.key, invoke, "permissionResult")
    }
  }

  @PermissionCallback
  fun permissionResult(invoke: Invoke) {
    val provider = provider(invoke.parseArgs(DavxArgs::class.java))
    invoke.resolve(JSObject().put("granted", provider != null && granted(provider)))
  }

  @Command
  fun chooseAccount(invoke: Invoke) {
    val intent = AccountManager.newChooseAccountIntent(
      null, null, arrayOf(DAVX_ACCOUNT), null, null, null, null,
    )
    activity.runOnUiThread {
      startActivityForResult(invoke, intent, "accountResult")
    }
  }

  @ActivityCallback
  fun accountResult(invoke: Invoke, result: ActivityResult) {
    val data = result.data
    val account = if (result.resultCode == Activity.RESULT_OK &&
      data?.getStringExtra(AccountManager.KEY_ACCOUNT_TYPE) == DAVX_ACCOUNT
    ) data.getStringExtra(AccountManager.KEY_ACCOUNT_NAME) else null
    if (account == null) invoke.resolve(JSObject())
    else invoke.resolve(JSObject().put("account", account))
  }

  @Command
  fun lists(invoke: Invoke) = run(invoke) { bridge, args ->
    mapOf("lists" to bridge.lists(args.account))
  }

  @Command
  fun tasks(invoke: Invoke) = run(invoke) { bridge, args ->
    mapOf("tasks" to bridge.tasks(account(args), list(args)))
  }

  @Command
  fun write(invoke: Invoke) = run(invoke) { bridge, args ->
    bridge.write(account(args), list(args), args.id, args.revision, args.task, args.token)
  }

  private fun run(invoke: Invoke, command: (DavxTasks, DavxArgs) -> Any) {
    worker.execute {
      try {
        val args = invoke.parseArgs(DavxArgs::class.java)
        val provider = provider(args) ?: throw DavxProblem("Choose an Android task provider first.")
        if (!installed(provider)) throw DavxProblem("The selected Android task provider is unavailable.")
        if (!granted(provider)) throw SecurityException()
        invoke.resolveObject(command(DavxTasks(activity.contentResolver, provider), args))
      } catch (_: SecurityException) {
        invoke.reject("Allow Taskies to access the Android task provider in Settings.", "PermissionRequired")
      } catch (error: DavxProblem) {
        invoke.reject(error.message, "ProviderUnavailable")
      } catch (_: Exception) {
        invoke.reject("The Android task provider could not complete the request.", "ProviderError")
      }
    }
  }

  private fun provider(args: DavxArgs): DavxProvider? = DavxProvider.entries.firstOrNull { it.key == args.provider }
  private fun account(args: DavxArgs): String = args.account ?: throw DavxProblem("Choose a DAVx⁵ account.")
  private fun list(args: DavxArgs): String = args.list ?: throw DavxProblem("Choose a DAVx⁵ task list.")

  private fun installed(provider: DavxProvider): Boolean {
    val packages = activity.packageManager
    val entry = packages.resolveContentProvider(provider.authority, 0) ?: return false
    if (entry.packageName != provider.packageName || !entry.exported) return false
    return try {
      PackageInfoCompat.getLongVersionCode(packages.getPackageInfo(provider.packageName, 0)) >=
        provider.minimumVersion
    } catch (_: PackageManager.NameNotFoundException) {
      false
    }
  }

  private fun granted(provider: DavxProvider): Boolean = provider.permissions.all {
    ContextCompat.checkSelfPermission(activity, it) == PackageManager.PERMISSION_GRANTED
  }
}
