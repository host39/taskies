package app.taskies

import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Fresh debug APK, real browser, two disposable Taskies APIs. No accounts or callbacks are seeded. */
@RunWith(AndroidJUnit4::class)
class OidcTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val browser = InstrumentationRegistry.getArguments().getString("taskiesOidcBrowser").orEmpty()
  // Use only the WebView touch and wait helpers. Launch through the app's normal launcher.
  private val app = ForegroundTask("oidc")
  private val accounts = """document.querySelector('nav[aria-label="Settings"] a[href="/settings/accounts"]')"""
  private val menu = """document.querySelector('nav[aria-label="Main"] button[aria-label="More Options"]')"""
  private data class Account(val name: String, val port: Int) {
    val server = "http://127.0.0.1:$port"
    val provider = "127.0.0.1:${port + 1}"
  }

  @Test
  fun returnsToTheSelectedAccountAndKeepsBothServersInSync() {
    assumeTrue(browser.isNotEmpty())
    val first = Account("one", 16580)
    val second = Account("two", 16582)
    val intent = requireNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    val activity = instrumentation.startActivitySync(intent)
    try {
      settings()
      connect(first)
      app.tap(accounts, "all accounts")
      app.tap(row("Add Account"), "add another account")
      connect(second)
      app.tap(accounts, "all accounts")
      details(first)
      app.tap(row("Sign Out"), "sign out of the first account")
      app.tap(row("Sign In"), "reconnect the first account")
      signIn(first)
      details(first)
      publish(first)
      details(second)
      publish(second)
    } finally {
      instrumentation.runOnMainSync { activity.finish() }
    }
  }

  private fun named(selector: String, title: String) =
    """[...document.querySelectorAll('$selector')].find(el =>
      (el.querySelector('.pref-label') ?? el).textContent.trim() === '$title')"""

  private fun row(name: String) = named("main button.pref-row", name)

  private fun settings() {
    app.tap(menu, "sidebar menu")
    app.tap(named("[role=menuitem]", "Settings"), "settings")
    app.tap(accounts, "accounts")
  }

  private fun input(selector: String, value: String) {
    app.until("enter $selector", """
      (() => {
        const input = document.querySelector('$selector');
        if (!input) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSONObject.quote(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()
    """)
  }

  private fun connect(account: Account) {
    app.tap(row("Taskies Server"), "Taskies account type")
    input("""main input[type=url][id$="-url"]""", account.server)
    input("""main input[id$="-name"]""", account.name)
    app.tap(named("main form button[type=submit]", "Next"), "connect to ${account.name}")
    val setup = File(context.dataDir, "oidc-${account.name}")
    input("""main input[id$="-setup"]""", setup.readText().trim())
    setup.delete()
    signIn(account)
    details(account)
  }

  private fun signIn(account: Account) {
    val provider = named("main button", "Sign in with Dex ${account.name}")
    app.until("provider address for ${account.name}",
      "($provider)?.nextElementSibling?.innerText.trim() === '${account.provider}'")
    app.tap(provider, "open ${account.name} in the browser")
    var sawBrowser = false
    val deadline = SystemClock.elapsedRealtime() + 90_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val root = instrumentation.uiAutomation.rootInActiveWindow
      when (root?.packageName?.toString()) {
        context.packageName -> if (app.evaluate(synced(account)) == "true") return
        browser -> {
          sawBrowser = true
          if (browserAction(root)) SystemClock.sleep(500)
        }
      }
      SystemClock.sleep(150)
    }
    throw AssertionError("OIDC browser did not return to a synced account at ${account.server} " +
      "(browser in foreground: $sawBrowser)")
  }

  /** Some browsers require a tap on the API's return page or confirmation before opening an app. */
  private fun browserAction(root: AccessibilityNodeInfo): Boolean {
    val choices = mutableListOf("Use without an account", "No thanks", "Not now", "Open Taskies")
    if (root.findAccessibilityNodeInfosByText("Taskies").isNotEmpty()) choices.add("Open")
    for (choice in choices) {
      val node = root.findAccessibilityNodeInfosByText(choice).firstOrNull {
        it.isVisibleToUser && (it.text?.toString() == choice || it.contentDescription?.toString() == choice)
      } ?: continue
      val button = generateSequence(node) { it.parent }.firstOrNull { it.isClickable } ?: continue
      if (button.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
    }
    return false
  }

  private fun synced(account: Account) =
    "(${row(account.name)})?.querySelector('.pref-summary')?.textContent.trim() === 'Synced · Taskies'"

  private fun details(account: Account) {
    app.tap(row(account.name), "select ${account.name}")
    app.until("selected server, verified identity and administrator settings", """
      ['${account.server}', 'Kilgore Trout', 'Manage Server Accounts']
        .every(value => document.querySelector('main')?.innerText.includes(value))
    """)
  }

  private fun publish(account: Account) {
    val title = "Project ${account.name}"
    app.tap("""document.querySelector('nav[aria-label="Main"] button[aria-label="Add Project"]')""", "add project")
    val name = """input[aria-label="Project name"]"""
    input(name, title)
    app.until("choose the project account", """
      (() => {
        const form = document.querySelector('$name')?.form;
        const select = form?.querySelector('select[aria-label="Account"]');
        const option = [...(select?.options ?? [])].find(item => item.text === '${account.name}');
        if (!option) return false;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()
    """)
    app.evaluate("document.querySelector('$name').form.requestSubmit()")
    val project = app.until("new project at ${account.name}", """
      document.querySelector('main h1')?.textContent.trim() === '$title' && location.pathname.startsWith('/projects/')
        ? decodeURIComponent(location.pathname.slice('/projects/'.length)) : null
    """)
    app.tap(menu, "sidebar menu")
    app.tap(named("[role=menuitem]", "Sync Now"), "publish project")
    settings()
    app.until("synced ${account.name} project", synced(account))
    File(context.filesDir, "project-${account.name}").writeText(JSONTokener(project).nextValue() as String)
  }
}
