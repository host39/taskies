package app.taskies

import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Test
import org.junit.runner.RunWith

/** Fresh debug APK, real browser, two disposable Taskies APIs. No accounts or callbacks are seeded. */
@RunWith(AndroidJUnit4::class)
class OidcTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val browser = InstrumentationRegistry.getArguments().getString("taskiesOidcBrowser").orEmpty()
  private val authelia = InstrumentationRegistry.getArguments().getString("taskiesOidcAuthelia") == "true"
  // Use only the WebView touch and wait helpers. Launch through the app's normal launcher.
  private val app = ForegroundTask("oidc")
  private val accounts = """document.querySelector('nav[aria-label="Settings"] a[href="/settings/accounts"]')"""
  private val browse = """document.querySelector('nav[aria-label="Phone"] button[aria-controls="sidebar"]')"""
  private val menu = """document.querySelector('nav[aria-label="Main"] button[aria-label="More Options"]')"""
  private data class Account(val name: String, val port: Int) {
    val server = "http://127.0.0.1:$port"
    val provider = "127.0.0.1:${port + 1}"
  }

  @Test
  fun returnsToTheSelectedAccountAndKeepsBothServersInSync() {
    check(browser.isNotEmpty()) { "The hosted fixture must supply the default Android browser." }
    val first = Account("one", 16580)
    val second = Account("two", 16582)
    val intent = requireNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    instrumentation.startActivitySync(intent)
    // The launcher disposes of the emulator after AndroidJUnitRunner reports the result.
    app.until("Today on the phone", "location.pathname === '/today' && innerWidth < 768 && Boolean($browse)")
    app.until("network access before sign-in", "navigator.onLine")
    settings()
    connect(first)
    backToAccountList()
    app.tap(row("Add Account"), "add another account")
    connect(second)
    backToAccountList()
    details(first)
    app.tap(row("Sign Out"), "sign out of the first account")
    app.tap(row("Sign In"), "reconnect the first account")
    signIn(first)
    details(first)
    publish(first)
    details(second)
    publish(second)
  }

  private fun named(selector: String, title: String) =
    """[...document.querySelectorAll('$selector')].find(el =>
      (el.querySelector('.pref-label') ?? el).textContent.trim() === '$title')"""

  private fun row(name: String) = named("main button.pref-row", name)

  private fun openDrawer(action: String) {
    // Navigation closes the previous drawer after the route changes. Hit-test and activate
    // Browse in one WebView turn so a change to the phone's bottom inset cannot move the target.
    app.until("closed, reachable Browse before $action", """
      (() => {
        const button = $browse;
        if (!button || button.disabled || button.getAttribute('aria-expanded') !== 'false') return false;
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!button.contains(hit)) return false;
        button.click();
        return true;
      })()
    """)
    app.until("Browse to expand before $action", "($browse)?.getAttribute('aria-expanded') === 'true'")
    app.until("the Browse drawer to settle before $action", """
      (() => {
        const drawer = document.getElementById('sidebar');
        return drawer && !drawer.inert && Math.abs(drawer.getBoundingClientRect().left) < 1;
      })()
    """)
  }

  private fun menuItem(title: String) {
    app.tap(menu, "open More Options for $title")
    app.until("the More Options menu to settle before $title", """
      (() => {
        const panel = document.querySelector('[role=menu][aria-label="More Options"]:popover-open');
        return panel && !panel.getAnimations().some(animation =>
          animation.pending || animation.playState === 'running');
      })()
    """)
    app.tap(named("[role=menu][aria-label=\"More Options\"] [role=menuitem]", title), title)
  }

  private fun settings() {
    openDrawer("Settings")
    menuItem("Settings")
    app.until("the Settings index", "location.pathname === '/settings' && Boolean($accounts)")
    app.tap(accounts, "open Accounts and Sync")
    waitForAccountList()
  }

  private fun backToAccountList() {
    app.tap("""document.querySelector('main header a[aria-label="Back"]')""", "back to Accounts and Sync")
    waitForAccountList()
  }

  private fun waitForAccountList() {
    app.until("the Accounts and Sync list", """
      location.pathname === '/settings/accounts' && !location.search &&
        document.querySelector('main h1')?.textContent.trim() === 'Accounts and Sync'
    """)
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
    val label = if (authelia) "Authelia" else "Dex"
    val provider = named("main button", "Sign in with $label ${account.name}")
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
    val choices = mutableListOf(
      "Use without an account", "Continue without an account", "No thanks", "Not now", "Open Taskies",
    )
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
    val identity = if (authelia) "Fixture ${account.name}" else "Kilgore Trout"
    app.until("selected server, verified identity and administrator settings", """
      ['${account.server}', '$identity', 'Manage Server Accounts']
        .every(value => document.querySelector('main')?.innerText.includes(value))
    """)
  }

  private fun publish(account: Account) {
    val title = "Project ${account.name}"
    openDrawer("adding $title")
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
    openDrawer("syncing $title")
    menuItem("Sync Now")
    // Sync Now closes the menu and leaves the drawer open on the project.
    menuItem("Accounts")
    waitForAccountList()
    app.until("synced ${account.name} project", synced(account))
    File(context.filesDir, "project-${account.name}").writeText(JSONTokener(project).nextValue() as String)
  }
}
