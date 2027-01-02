package app.taskies

import android.app.Activity
import android.os.Build
import android.os.CancellationSignal
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.credentials.CreateCredentialResponse
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import androidx.credentials.exceptions.domerrors.InvalidStateError
import androidx.credentials.exceptions.domerrors.NotAllowedError
import androidx.credentials.exceptions.publickeycredential.CreatePublicKeyCredentialDomException
import androidx.credentials.exceptions.publickeycredential.GetPublicKeyCredentialDomException
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class CeremonyArgs {
  /** WebAuthn options as JSON: creation options for `create`, request options for `get`. */
  lateinit var options: String
}

@InvokeArg
class RecoveryScreenArgs {
  lateinit var lease: String
  var enabled = false
}

/**
 * The `credentials` plugin (src/credentials.rs registers it, docs/e2ee.md "Where Keys Work"):
 * security keys and passkeys that unlock end-to-end encryption, through Credential Manager, since
 * the web view has no WebAuthn. The web app builds the WebAuthn options (with the PRF extension)
 * and reads the credential; this class only hands them over. A credential holds the PRF output,
 * the vault slot's secret: it goes back to the web app and is never logged.
 *
 * Credential Manager checks the options' relying party id (the sync server's host) against that
 * server's Digital Asset Links, so the server must list this app (docs/env.md "Android App").
 */
@TauriPlugin
class CredentialPlugin(private val activity: Activity) : Plugin(activity) {
  private val manager by lazy { CredentialManager.create(activity) }

  @Volatile private var ownerView: WebView? = null
  private val protectedScreens = mutableSetOf<String>()
  private val closedEarly = mutableSetOf<String>()

  override fun load(webView: WebView) {
    super.load(webView)
    ownerView = webView
  }

  @Command
  fun recoveryScreen(invoke: Invoke) {
    val args = invoke.parseArgs(RecoveryScreenArgs::class.java)
    val view = ownerView
    activity.runOnUiThread {
      if (view == null || view !== MainActivity.page) {
        invoke.reject("The recovery key screen is no longer available.")
      } else if (args.enabled) {
        // A page can close before its enable request reaches this thread.
        if (closedEarly.remove(args.lease)) {
          invoke.reject("The recovery key screen has closed.")
        } else {
          protectedScreens.add(args.lease)
          activity.window.addFlags(FLAG_SECURE)
          view.postOnAnimation { invoke.resolve() }
        }
      } else {
        // Keep the old frame protected until the WebView can draw the key's removal.
        view.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
          override fun onComplete(requestId: Long) {
            if (!protectedScreens.remove(args.lease)) closedEarly.add(args.lease)
            if (protectedScreens.isEmpty()) activity.window.clearFlags(FLAG_SECURE)
            invoke.resolve()
          }
        })
      }
    }
  }

  /** Whether passkeys can work here: Credential Manager needs Android 9 or later. */
  @Command
  fun support(invoke: Invoke) {
    val result = JSObject()
    result.put("available", Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
    invoke.resolve(result)
  }

  @Command
  fun create(invoke: Invoke) {
    val args = invoke.parseArgs(CeremonyArgs::class.java)
    val request = CreatePublicKeyCredentialRequest(args.options)
    manager.createCredentialAsync(
      activity,
      request,
      CancellationSignal(),
      ContextCompat.getMainExecutor(activity),
      object : CredentialManagerCallback<CreateCredentialResponse, CreateCredentialException> {
        override fun onResult(result: CreateCredentialResponse) {
          val json = (result as? CreatePublicKeyCredentialResponse)?.registrationResponseJson
          if (json == null) invoke.reject("No key answered.", "Failed") else answer(invoke, json)
        }

        override fun onError(e: CreateCredentialException) {
          val code = when {
            e is CreateCredentialCancellationException -> "Cancelled"
            e is CreatePublicKeyCredentialDomException && e.domError is InvalidStateError -> "InvalidState"
            e is CreatePublicKeyCredentialDomException && e.domError is NotAllowedError -> "Cancelled"
            else -> "Failed"
          }
          invoke.reject("The key could not be made.", code)
        }
      }
    )
  }

  @Command
  fun get(invoke: Invoke) {
    val args = invoke.parseArgs(CeremonyArgs::class.java)
    val request = GetCredentialRequest(listOf(GetPublicKeyCredentialOption(args.options)))
    manager.getCredentialAsync(
      activity,
      request,
      CancellationSignal(),
      ContextCompat.getMainExecutor(activity),
      object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
        override fun onResult(result: GetCredentialResponse) {
          val json = (result.credential as? PublicKeyCredential)?.authenticationResponseJson
          if (json == null) invoke.reject("No key answered.", "Failed") else answer(invoke, json)
        }

        override fun onError(e: GetCredentialException) {
          val code = when {
            e is GetCredentialCancellationException || e is NoCredentialException -> "Cancelled"
            e is GetPublicKeyCredentialDomException && e.domError is NotAllowedError -> "Cancelled"
            else -> "Failed"
          }
          invoke.reject("The key could not be used.", code)
        }
      }
    )
  }

  private fun answer(invoke: Invoke, json: String) {
    val result = JSObject()
    result.put("credential", json)
    invoke.resolve(result)
  }
}
