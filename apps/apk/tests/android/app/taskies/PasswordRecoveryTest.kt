package app.taskies

import android.os.Bundle
import android.os.SystemClock
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Drives the installed debug app against the disposable API and Mailpit in recovery/run-hosted.sh. */
@RunWith(AndroidJUnit4::class)
class PasswordRecoveryTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val app = ForegroundTask("password-recovery")
  private val server = "http://127.0.0.1:16584"
  private val mailbox = "http://127.0.0.1:16585/api/v1"
  private val account = "Recovery Fixture"
  private val project = "Garden"
  private val task = "Prune roses"
  private val menu = "nav[aria-label=\"Main\"] button[aria-label=\"More Options\"]"
  private val code = "input[autocomplete=\"one-time-code\"]:enabled"
  private val signInPassword = "main input[autocomplete=\"current-password\"]"

  private data class Fixture(
    val setup: String,
    val username: String,
    val password: String,
    val replacement: String,
    val notes: String,
  ) {
    val email = "$username@example.test"
  }

  @Test
  fun verifyAddressAndPublishTask() = inInstalledApp { fixture, activity ->
    chooseServer()
    checkpoint("registration")
    fill("main input[autocomplete^=username]", fixture.username)
    fill("main input[autocomplete=new-password]", fixture.password)
    fill("main input[id$='-setup']", fixture.setup)
    submit(named("main form button[type=submit]", "Create Account"), "create account")
    waitForSync()

    checkpoint("email-request")
    tapNamed("main button.pref-row", account)
    tapNamed("main button.pref-row", "Add Email Address")
    val emailDialog = "dialog[open][aria-label=\"Add Email Address\"]"
    fill("$emailDialog input[type=email]", fixture.email)
    val emailSubmit = "$emailDialog button[type=submit]"
    submit(named(emailSubmit, "Send Verification Code"), "send verification code")
    val password = "dialog[open] input[autocomplete=current-password]"
    app.until("password confirmation or email verification", """
      Boolean(document.querySelector(${JSONObject.quote(password)}) ||
        document.querySelector(${JSONObject.quote("$emailDialog $code")}))
    """)
    if (app.evaluate("Boolean(document.querySelector(${JSONObject.quote(password)}))") == "true") {
      fill(password, fixture.password)
      val confirm = "dialog[open]:has(input[type=password]) button[type=submit]"
      submit(named(confirm, "Continue"), "confirm the current password")
    }
    checkpoint("verification-form")
    app.until("the installed app to request the email verification code", """
      Boolean(document.querySelector(${JSONObject.quote("$emailDialog $code")}))
    """)
    checkpoint("verification-mail")
    fill("$emailDialog $code", readCode(fixture, recovery = false))
    checkpoint("email-confirmation")
    submit(named(emailSubmit, "Verify Email Address"), "verify the email address")
    app.until("the verified email address in Settings", """
      [...document.querySelectorAll('button.pref-row .pref-summary')].some(row =>
        row.textContent.trim() === ${JSONObject.quote(fixture.email)})
    """)

    checkpoint("project")
    openDrawer()
    tap("nav[aria-label=\"Main\"] button[aria-label=\"Add Project\"]", "add project")
    val projectName = "input[aria-label=\"Project name\"]"
    fill(projectName, project)
    app.until("choose the synced account for the new project", """
      (() => {
        const form = document.querySelector(${JSONObject.quote(projectName)})?.form;
        const select = form?.querySelector('select[aria-label="Account"]');
        const option = [...(select?.options ?? [])].find(item => item.text === '$account');
        if (!option) return false;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()
    """)
    app.evaluate("document.querySelector(${JSONObject.quote(projectName)}).form.requestSubmit()")
    app.until("the new project to open", "document.querySelector('main h1')?.textContent.trim() === '$project'")
    checkpoint("task")
    tap("main button.add-row", "add task in the new project")
    val quickAdd = "dialog[open][aria-label=\"Quick Add\"]"
    fill("$quickAdd input[aria-label=\"Task name\"]", task)
    fill("$quickAdd textarea[aria-label=Description]", fixture.notes)
    app.until("the original task form to be ready to submit", """
      (() => {
        const dialog = document.querySelector(${JSONObject.quote(quickAdd)});
        const form = dialog?.querySelector('form');
        return form?.querySelector('input[aria-label="Task name"]')?.value === '$task' &&
          form.querySelector('textarea[aria-label=Description]')?.value === ${JSONObject.quote(fixture.notes)} &&
          Boolean(form.querySelector('button[type=submit]:enabled'));
      })()
    """)
    // Use the form's normal submit event without treating phone IME movement as part of recovery.
    app.evaluate("document.querySelector(${JSONObject.quote("$quickAdd form")}).requestSubmit()")
    app.until("the original task form to close", "!document.querySelector(${JSONObject.quote(quickAdd)})")
    app.until("the original task to appear in its project", "Boolean($originalTask)")
    checkpoint("upload-drawer")
    openDrawer()
    checkpoint("upload-sync")
    menuItem("Sync Now")
    checkpoint("upload-account")
    menuItem("Accounts")
    waitForAccountList()
    waitForSync()
    verifyRecoveryDisplay(fixture.replacement, activity)
  }

  @Test
  fun recoverByCodeAndReadOriginalTask() = inInstalledApp { fixture, _ ->
    chooseServer()
    checkpoint("recovery-request")
    tapNamed("main button", "Forgot password?")
    fill("form[aria-label=\"Recover Your Password\"] input[type=email]", fixture.email)
    submit(named("main form button[type=submit]", "Send Recovery Email"), "send recovery email")
    app.until("the selected server beside the recovery code", """
      (() => {
        const field = document.querySelector(${JSONObject.quote("main $code")});
        return field?.labels?.[0]?.textContent.trim() === 'Recovery Code' &&
          field.form.innerText.includes('$server');
      })()
    """)
    checkpoint("recovery-mail")
    fill("main $code", readCode(fixture, recovery = true))
    checkpoint("password-reset")
    submit(named("main form button[type=submit]", "Continue"), "verify recovery code")
    val newPassword = "form[aria-label=\"Choose a New Password\"]"
    fill("$newPassword input[id$='-password']", fixture.replacement)
    fill("$newPassword input[id$='-confirm']", fixture.replacement)
    submit("document.querySelector(${JSONObject.quote("$newPassword button[type=submit]")})", "change password")
    app.until("managed-vault recovery success", """
      [...document.querySelectorAll('main [role=status]')].some(node =>
        node.innerText.includes('Password changed. Sign in with it.') &&
        node.innerText.includes('Your encrypted data stays in place.'))
    """)
    tapNamed("main [role=status] button", "Sign In")
    app.until("the recovered username in the sign-in form", """
      document.querySelector('main input[autocomplete^=username]')?.value === ${JSONObject.quote(fixture.username)}
    """)
    checkpoint("old-password")
    fill(signInPassword, fixture.password)
    submit(named("main form button[type=submit]", "Sign In"), "sign in")
    app.until("the previous password to be rejected", """
      document.querySelector('main form [role=alert]')?.textContent.includes('Wrong username or password.')
    """)
    checkpoint("new-password")
    fill(signInPassword, fixture.replacement)
    submit(named("main form button[type=submit]", "Sign In"), "sign in")
    waitForSync()
    checkpoint("restored-task")
    openDrawer()
    tapNamed("nav[aria-label=Main] a[href^='/projects/'] span.truncate", project)
    activate(originalTask, "open the synced original task")
    app.until("the original task description on a fresh install", """
      document.querySelector('textarea[aria-label=Description]')?.value === ${JSONObject.quote(fixture.notes)}
    """)
  }

  private fun verifyRecoveryDisplay(passphrase: String, activity: MainActivity) {
    tapNamed("main button.pref-row", account)
    val enable = """
      [...document.querySelectorAll('main label.pref-row')].find(row =>
        row.querySelector('.pref-label')?.textContent.trim() === 'Enable End-to-End Encryption'
      )?.querySelector('input')
    """
    activate(enable, "enable end-to-end encryption")
    val dialog = """dialog[open]:has(input[id$="-one"])"""
    fill("""$dialog input[id$="-one"]""", passphrase)
    fill("""$dialog input[id$="-two"]""", passphrase)
    submit(named("$dialog button[type=submit]", "Continue"), "prepare the recovery key")
    app.until("the recovery key display", """Boolean(document.querySelector('dialog[open] output[aria-label="Recovery Key"]'))""")
    instrumentation.runOnMainSync {
      assertTrue("A displayed recovery key must be protected", (activity.window.attributes.flags and FLAG_SECURE) != 0)
    }

    tapNamed("dialog[open]:has(output[aria-label='Recovery Key']) button", "Cancel")
    app.until("the recovery key display to close", """!document.querySelector('dialog[open] output[aria-label="Recovery Key"]')""")
    val deadline = SystemClock.elapsedRealtime() + 5_000
    while (SystemClock.elapsedRealtime() < deadline) {
      var secure = true
      instrumentation.runOnMainSync { secure = (activity.window.attributes.flags and FLAG_SECURE) != 0 }
      if (!secure) return
      Thread.sleep(100)
    }
    throw AssertionError("The Android window is still protected after closing the recovery key")
  }

  private fun checkpoint(step: String) {
    instrumentation.sendStatus(2, Bundle().apply { putString("recovery", step) })
  }

  private fun inInstalledApp(exercise: (Fixture, MainActivity) -> Unit) {
    checkpoint("fixture")
    val file = File(context.dataDir, "recovery-fixture")
    val values = file.readLines()
    check(values.size == 5 && file.delete()) { "The disposable recovery fixture was not staged" }
    val fixture = Fixture(values[0], values[1], values[2], values[3], values[4])
    checkpoint("launch")
    val intent = requireNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    val activity = instrumentation.startActivitySync(intent) as MainActivity
    // The launcher removes the fresh install after AndroidJUnitRunner has reported its result.
    app.until("the phone layout", "innerWidth < 768 && Boolean(document.querySelector('nav[aria-label=Phone]'))")
    exercise(fixture, activity)
  }

  private fun chooseServer() {
    checkpoint("server")
    openAccountSettings()
    tapNamed("main button.pref-row", "Taskies Server")
    fill("main input[type=url][id$='-url']", server)
    fill("main input[id$='-name']", account)
    submit(named("main form button[type=submit]", "Next"), "select server")
  }

  private fun openAccountSettings() {
    openDrawer()
    menuItem("Settings")
    app.until("the Settings index", "location.pathname === '/settings'")
    tap("nav[aria-label=Settings] a[href='/settings/accounts']", "account settings")
    waitForAccountList()
  }

  private fun menuItem(title: String) {
    tap(menu, "open More Options")
    val panel = """[role=menu][aria-label="More Options"]:popover-open"""
    app.until("the More Options menu to settle", """
      (() => {
        const menu = document.querySelector(${JSONObject.quote(panel)});
        return menu && !menu.getAnimations().some(animation =>
          animation.pending || animation.playState === 'running');
      })()
    """)
    tapNamed("$panel [role=menuitem]", title)
  }

  private fun openDrawer() {
    app.evaluate("document.activeElement?.blur()")
    val browse = "nav[aria-label=Phone] button[aria-controls=sidebar]"
    if (app.evaluate("document.querySelector('$browse')?.getAttribute('aria-expanded') === 'true'") != "true") {
      tap("$browse[aria-expanded=false]", "open Browse")
    }
    app.until("the Browse drawer to settle", """
      (() => {
        const drawer = document.getElementById('sidebar');
        return drawer && !drawer.inert && Math.abs(drawer.getBoundingClientRect().left) < 1;
      })()
    """)
  }

  private fun waitForAccountList() {
    app.until("the Accounts and Sync list", """
      location.pathname === '/settings/accounts' && !location.search &&
        document.querySelector('main h1')?.textContent.trim() === 'Accounts and Sync'
    """)
  }

  private fun waitForSync() {
    app.until("the managed Taskies account to sync", """
      (${named("main button.pref-row", account)})?.querySelector('.pref-summary')?.textContent.trim() === 'Synced · Taskies'
    """)
  }

  private val originalTask = """
    [...document.querySelectorAll('main button[data-open-task]')].find(button =>
      button.querySelector(':scope > span > span:first-child')?.textContent.trim() === '$task')
  """

  private fun named(selector: String, title: String): String = """
    [...document.querySelectorAll(${JSONObject.quote(selector)})].find(node =>
      (node.querySelector('.pref-label') ?? node).textContent.trim() === ${JSONObject.quote(title)})
  """

  private fun tapNamed(selector: String, title: String) = activate(named(selector, title), title)

  private fun tap(selector: String, description: String) =
    activate("document.querySelector(${JSONObject.quote(selector)})", description)

  private fun activate(expression: String, label: String) {
    // Open the installed app's real controls without sending coordinates that can
    // change while Android's input method is closing.
    app.until("activate $label", """
      (() => {
        const node = ($expression);
        if (!node || node.disabled || node.closest('[inert]') || !node.getClientRects().length) return false;
        node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        const rect = node.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!node.contains(hit)) return false;
        node.click();
        return true;
      })()
    """)
  }

  private fun submit(button: String, description: String) {
    // Exercise the real form's validation and handler without depending on IME motion.
    app.until("submit $description", """
      (() => {
        const button = ($button);
        if (!button?.form || button.disabled || !button.getClientRects().length) return false;
        button.form.requestSubmit(button);
        return true;
      })()
    """)
  }

  private fun fill(selector: String, value: String) {
    app.until("enter the requested form field", """
      (() => {
        const field = document.querySelector(${JSONObject.quote(selector)});
        if (!field || field.disabled || !field.getClientRects().length) return false;
        const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSONObject.quote(value)});
        field.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()
    """)
  }

  private fun mailboxJson(path: String): JSONObject {
    val connection = URI.create("$mailbox/$path").toURL().openConnection() as HttpURLConnection
    try {
      connection.connectTimeout = 2_000
      connection.readTimeout = 2_000
      check(connection.responseCode == 200) { "The disposable mailbox was unavailable" }
      return connection.inputStream.bufferedReader().use { JSONObject(it.readText()) }
    } finally {
      connection.disconnect()
    }
  }

  private fun readCode(fixture: Fixture, recovery: Boolean): String {
    val deadline = SystemClock.elapsedRealtime() + 30_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val messages = mailboxJson("messages").optJSONArray("messages") ?: JSONArray()
      for (index in 0 until messages.length()) {
        val message = messages.getJSONObject(index)
        if (message.getJSONArray("To").optJSONObject(0)?.optString("Address") != fixture.email) continue
        val id = message.getString("ID")
        check(id.matches(Regex("[A-Za-z0-9_-]+"))) { "The disposable mailbox returned an invalid message ID" }
        val lines = mailboxJson("message/$id").getString("Text").lines()
        val isRecovery = lines.any { it.startsWith("$server/auth/recover?") }
        val code = lines.getOrNull(2)?.trim()
        if (isRecovery == recovery && !code.isNullOrEmpty()) return code
      }
      SystemClock.sleep(150)
    }
    throw AssertionError("The matching verification or recovery email did not arrive")
  }
}
