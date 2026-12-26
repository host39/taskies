package app.taskies

import android.accessibilityservice.AccessibilityServiceInfo
import android.database.sqlite.SQLiteDatabase
import android.graphics.Rect
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

private const val FILE_NAME = PngHandoffReceiver.FILE_NAME
private const val MIME = PngHandoffReceiver.MIME
private const val APP_LABEL = "Taskies PNG Fixture"
private const val RECEIVER_LABEL = "Receive Taskies PNG Fixture"
private const val RECEIPT_PREFIX = PngHandoffReceiver.RECEIPT_PREFIX
private val CHOOSER_PACKAGES = setOf("android", "com.android.intentresolver", "com.google.android.intentresolver")
private const val TASK_ID = "attachment-handoff-task"
private const val CHOOSER_SETTLE_MS = 350L

@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 35)
class AttachmentHandoffTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val app = ForegroundTask(TASK_ID)
  private val file by lazy { PngHandoffReceiver.fixturePng() }
  private val cache = File(instrumentation.targetContext.cacheDir, "opened-attachments")
  private val task = "document.querySelector('dialog.task-sheet[open]')"
  private val preview = "document.querySelector('dialog[open][aria-label=\"Preview $FILE_NAME\"]')"
  private val details = "($preview)?.querySelector('section[aria-label=\"Preview Unavailable\"]')"
  private val openButton = "Array.from(($details)?.querySelectorAll('button') ?? [])" +
    ".find(button => button.textContent.trim() === 'Open in Another App')"

  @Test
  fun handsOriginalPngToAnotherAppAfterConfirmation() {
    assumeTrue(InstrumentationRegistry.getArguments().getString("taskiesAttachmentHandoff") == "true")
    // The launcher restarts Taskies after AndroidJUnitRunner finishes reporting.
    app.open("PNG handoff fixture", seed = ::seed, finishAfterActions = false) {
      openFallback()
      app.tap("($preview)?.querySelector('[aria-label=\"Close Preview\"]')", "dismiss handoff preview")
      app.until("return from handoff preview", "($preview) === null && Boolean($task)")
      assertTrue("Dismissing the preview should leave no staged attachment", stagedFiles().isEmpty())

      openFallback()
      assertTrue("Opening a preview should leave no staged attachment", stagedFiles().isEmpty())
      app.tap(openButton, "confirm PNG system handoff")
      val handoff = app.until("native attachment handoff responded", """
        ($preview) === null ? 'started' : ($details)?.querySelector('[role="alert"]') ? 'failed' : null
      """)
      assertEquals("Taskies reported an error before starting Android's chooser", "\"started\"", handoff)
      val staged = stagedFiles().single()
      val authority = "${instrumentation.targetContext.packageName}.attachments"
      val uri = FileProvider.getUriForFile(instrumentation.targetContext, authority, staged)
      val providerMime = instrumentation.targetContext.contentResolver.getType(uri)
      assertEquals("FileProvider must resolve the staged PNG as image/png", MIME, providerMime)
      val choice = clickReceiver(providerMime)

      verifyReceiverReceipt(choice)
      assertEquals("Handoff must stage exactly one copy", listOf(staged), stagedFiles())
      assertEquals(FILE_NAME, staged.name)
      assertArrayEquals(file, staged.readBytes())
      app.shell("input keyevent KEYCODE_BACK")
      app.until("return from Android PNG receiver", "($preview) === null && Boolean($task)")
    }
  }

  private fun openFallback() {
    val thumbnail = "($task)?.querySelector('button[aria-label=\"Preview $FILE_NAME\"] img')"
    app.until("PNG thumbnail loaded", "($thumbnail)?.naturalWidth === 8")
    // Fail one preview decode while keeping the native blob valid and byte-for-byte intact.
    app.evaluate("""
      (() => {
        const create = URL.createObjectURL;
        URL.createObjectURL = function(blob) {
          const url = create.call(URL, blob);
          if (blob.type === '$MIME') {
            URL.createObjectURL = create;
            URL.revokeObjectURL(url);
          }
          return url;
        };
      })()
    """)
    app.tap("($task)?.querySelector('button[aria-label=\"Preview $FILE_NAME\"]')", "preview handoff PNG")
    app.until("PNG fallback offers system handoff", "Boolean($openButton)")
  }

  private data class ChooserTarget(val windowId: Int, val bounds: Rect, val view: String)

  private data class PickerChoice(val labels: List<String>, val target: ChooserTarget)

  private fun verifyReceiverReceipt(choice: PickerChoice) {
    val receiverPackage = instrumentation.context.packageName
    var receiverWindow = false
    var chooserWindow = false
    var fixtureSelected = false
    var onceAvailable = false
    var onceTapped = false
    val visibleLabels = linkedSetOf<String>()
    var receipt: String? = null
    awaitSystemUi("PNG fixture receiver reports the handoff", {
      " (receiver window $receiverWindow, chooser window $chooserWindow, " +
        "fixture selected $fixtureSelected, Just once available $onceAvailable, " +
        "Just once tapped $onceTapped, chooser labels ${visibleLabels.joinToString(", ")}, " +
        "tapped chooser target ${choice.target.view} at ${choice.target.bounds.toShortString()}, " +
        "fixture activity events ${receiverActivityEvents(receiverPackage)}, " +
        "receiver resumed ${receiverResumed(receiverPackage)})"
    }) { root ->
      val owner = root.packageName?.toString()
      if (owner in CHOOSER_PACKAGES) {
        chooserWindow = true
        val nodes = chooserNodes(root).filter { it.isVisibleToUser }.toList()
        for (node in nodes) {
          for (label in nodeLabels(node)) {
            if (visibleLabels.size < 16) visibleLabels.add(label)
          }
        }
        val selectedHere = nodes.any { node ->
          matchesFixture(nodeLabels(node), choice.labels) && generateSequence(node) { it.parent }.any {
            it.collectionItemInfo?.isSelected == true || (it.isCheckable && it.isChecked)
          }
        }
        val once = nodes.firstOrNull { node ->
          node.isClickable && node.isEnabled &&
            (node.viewIdResourceName?.endsWith(":id/button_once") == true ||
              nodeLabels(node).any { it.equals("Just once", ignoreCase = true) })
        }
        if (selectedHere) fixtureSelected = true
        if (once != null) onceAvailable = true
        if (selectedHere && !onceTapped && once != null && root.window?.isActive != false) {
          onceTapped = tapChooserNode(once)
        }
      }
      if (owner != receiverPackage) return@awaitSystemUi false
      receiverWindow = true
      receipt = chooserNodes(root).mapNotNull { node ->
        node.contentDescription?.toString()?.takeIf { it.startsWith(RECEIPT_PREFIX) }
      }.firstOrNull()
      receipt != null
    }
    val parts = requireNotNull(receipt).removePrefix(RECEIPT_PREFIX).split(' ')
    assertEquals("The fixture receiver rejected the handoff", "received", parts.first())
    assertEquals("The receiver must report exactly one digest and UID", 3, parts.size)
    assertEquals("The receiver must read the original PNG", PngHandoffReceiver.digest(file), parts[1])
    val receiverUid = parts[2].toIntOrNull()
    assertEquals("The receipt must come from the installed fixture APK", instrumentation.context.applicationInfo.uid, receiverUid)
    assertTrue("The fixture must read the URI under a separate UID", receiverUid != Process.myUid())
  }

  private fun receiverResumed(receiverPackage: String): Boolean = ParcelFileDescriptor.AutoCloseInputStream(
    instrumentation.uiAutomation.executeShellCommand("dumpsys activity activities")
  ).bufferedReader().use { reader ->
    reader.lineSequence().any { line ->
      line.contains("topResumedActivity=") && line.contains("$receiverPackage/${PngHandoffReceiver::class.java.name}")
    }
  }

  private fun receiverActivityEvents(receiverPackage: String): String {
    val component = "$receiverPackage/${PngHandoffReceiver::class.java.name}"
    val process = "$receiverPackage:png_receiver"
    val activityEvents = setOf(
      "wm_create_activity", "wm_new_intent", "wm_restart_activity",
      "wm_resume_activity", "wm_finish_activity"
    )
    val processEvents = setOf(
      "am_proc_start", "am_proc_bound", "am_proc_died", "am_crash", "am_anr", "am_kill"
    )
    val filter = (activityEvents + processEvents).joinToString(" ")
    val envelope = Regex("""\b((?:wm|am)_\w+):\s*\[(.*)\]$""")
    val className = Regex("""(?:"|\bL)((?:app[./]taskies|androidx|kotlin|android|java)[./][\w.$/]{1,100})(?:"|;)""")
    val events = ParcelFileDescriptor.AutoCloseInputStream(
      instrumentation.uiAutomation.executeShellCommand("logcat -b events -d -t 1000 -s $filter")
    ).bufferedReader().use { reader ->
      reader.lineSequence().mapNotNull { line ->
        val (_, tag, payload) = envelope.find(line)?.groupValues ?: return@mapNotNull null
        val fields = payload.split(',')
        val name = when (tag) {
          in activityEvents -> component
          "am_anr" -> receiverPackage
          in processEvents -> process
          else -> return@mapNotNull null
        }
        if (fields.none { it.trim() == name }) return@mapNotNull null

        // Android's crash message can contain an attachment URI. Return only fixed categories.
        val failure = when {
          tag != "am_crash" -> ""
          "NoClassDefFoundError" in payload || "ClassNotFoundException" in payload -> {
            val missing = className.find(payload)?.groupValues?.get(1)
            if (missing == null) "(missing class)" else "(missing class $missing)"
          }
          "SecurityException" in payload -> "(security exception)"
          else -> "(other exception)"
        }
        "$tag$failure"
      }.toList().takeLast(12)
    }
    return events.joinToString().ifBlank { "none" }
  }

  private fun clickReceiver(providerMime: String?): PickerChoice {
    val automation = instrumentation.uiAutomation
    automation.serviceInfo = automation.serviceInfo.apply {
      flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
        AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
    }
    val installedLabel = instrumentation.context.applicationInfo
      .loadLabel(instrumentation.context.packageManager).toString().trim()
    val targetLabel = instrumentation.targetContext.applicationInfo
      .loadLabel(instrumentation.targetContext.packageManager).toString().trim()
    val labels = setOf(APP_LABEL, RECEIVER_LABEL, installedLabel).filter { it.isNotBlank() && it != targetLabel }
    val visibleLabels = linkedSetOf<String>()
    var systemWindow = false
    var receiverWindow = false
    var fixtureLabel = false
    var clickableRow = false
    var candidate: ChooserTarget? = null
    var candidateSince = 0L
    var tapped: ChooserTarget? = null
    var scrolls = 0
    var lastScroll = SystemClock.elapsedRealtime()
    awaitSystemUi("Android chooser lists the PNG fixture receiver", {
      " (system window $systemWindow, receiver window $receiverWindow, " +
        "fixture label $fixtureLabel, clickable row $clickableRow, scrolls $scrolls, " +
        "last active chooser target ${candidate?.view} at ${candidate?.bounds?.toShortString()}, " +
        "fixture app label ${safeLabel(installedLabel)}, FileProvider MIME $providerMime, " +
        "chooser launch MIME ${chooserMime()}, visible chooser labels ${visibleLabels.joinToString(", ")})"
    }) { root ->
      val packageName = root.packageName?.toString()
      if (packageName == instrumentation.context.packageName) receiverWindow = true
      if (packageName !in CHOOSER_PACKAGES) return@awaitSystemUi false
      systemWindow = true
      val nodes = chooserNodes(root).filter { it.isVisibleToUser }.toList()
      val labeled = nodes.map { it to nodeLabels(it) }.sortedBy { (_, names) -> names.none { it in labels } }
      val now = SystemClock.elapsedRealtime()
      for ((node, names) in labeled) {
        for (name in names) {
          if (visibleLabels.size < 16) visibleLabels.add(name)
        }
        if (!matchesFixture(names, labels)) continue
        fixtureLabel = true
        val row = generateSequence(node) { it.parent }
          .firstOrNull { it.isClickable && it.isEnabled && it.isVisibleToUser }
        if (row == null) continue
        clickableRow = true
        if (root.window?.isActive != true) return@awaitSystemUi false
        val bounds = Rect().also(row::getBoundsInScreen)
        if (bounds.isEmpty) continue
        val target = ChooserTarget(
          row.windowId, bounds, row.viewIdResourceName ?: row.className.toString()
        )
        // The chooser animates in. Tap the actionable app tile after it stops moving.
        if (candidate != target) {
          candidate = target
          candidateSince = now
        } else if (now - candidateSince >= CHOOSER_SETTLE_MS && tapChooserNode(row)) {
          tapped = target
          return@awaitSystemUi true
        }
        return@awaitSystemUi false
      }
      if (root.window?.isActive != true) return@awaitSystemUi false
      candidate = null
      if (scrolls < 3 && now - lastScroll >= 1_500 && nodes.firstOrNull { node ->
          node.isScrollable && node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD }
        }?.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD) == true) {
        scrolls++
        lastScroll = now
      }
      false
    }
    return PickerChoice(labels, requireNotNull(tapped))
  }

  private fun tapChooserNode(node: AccessibilityNodeInfo): Boolean {
    val bounds = Rect()
    node.getBoundsInScreen(bounds)
    if (bounds.isEmpty) return false
    val began = SystemClock.uptimeMillis()
    for (action in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
      val event = MotionEvent.obtain(began, SystemClock.uptimeMillis(), action,
        bounds.exactCenterX(), bounds.exactCenterY(), 0)
      try {
        event.source = InputDevice.SOURCE_TOUCHSCREEN
        assertTrue("Android refused a chooser touchscreen event", instrumentation.uiAutomation.injectInputEvent(event, true))
      } finally {
        event.recycle()
      }
    }
    return true
  }

  private fun nodeLabels(node: AccessibilityNodeInfo): List<String> =
    sequenceOf(node.text, node.contentDescription).filterNotNull()
      .map { safeLabel(it.toString()) }.filter { it.isNotBlank() }.toList()

  private fun matchesFixture(names: List<String>, fixtureLabels: List<String>): Boolean =
    names.any { name -> fixtureLabels.any { label ->
      name == label || name.startsWith("$label ") || name == "Open with $label"
    } }

  private fun chooserNodes(root: AccessibilityNodeInfo): Sequence<AccessibilityNodeInfo> = sequence {
    yield(root)
    for (index in 0 until root.childCount) root.getChild(index)?.let { yieldAll(chooserNodes(it)) }
  }

  private fun safeLabel(text: String): String = text.replace(Regex("[^\\p{L}\\p{N} .!?,&()/-]"), " ")
    .replace(Regex("\\s+"), " ").trim().take(72)

  /** Android 15 copies the nested VIEW MIME into the outer chooser's ClipData. */
  private fun chooserMime(): String = ParcelFileDescriptor.AutoCloseInputStream(
    instrumentation.uiAutomation.executeShellCommand("dumpsys activity -a activities")
  ).bufferedReader().use { reader ->
    val mime = Regex("""clip=\{([\w.+*-]+/[\w.+*-]+)(?:\s|\})""")
    reader.lineSequence().filter { it.contains("act=android.intent.action.CHOOSER") }
      .mapNotNull { mime.find(it)?.groupValues?.get(1) }.firstOrNull() ?: "unavailable"
  }

  private fun awaitSystemUi(
    description: String,
    details: () -> String = { "" },
    check: (AccessibilityNodeInfo) -> Boolean,
  ) {
    val deadline = SystemClock.elapsedRealtime() + 20_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val automation = instrumentation.uiAutomation
      val roots = listOfNotNull(automation.rootInActiveWindow) + automation.windows.mapNotNull { it.root }
      if (roots.any(check)) return
      SystemClock.sleep(100)
    }
    throw AssertionError("The Android attachment handoff check timed out: $description${details()}")
  }

  private fun stagedFiles() = cache.walkTopDown().filter { it.isFile }.toList()

  private fun seed(store: SQLiteDatabase) {
    val id = "native-png-handoff"
    val row = JSONObject()
      .put("id", id).put("taskId", TASK_ID).put("name", FILE_NAME)
      .put("mimeType", MIME).put("size", file.size).put("sha256", PngHandoffReceiver.digest(file))
      .put("createdAt", 1000).put("updatedAt", 1000)
    store.execSQL("INSERT INTO records (kind, id, value) VALUES ('attachments', ?, ?)",
      arrayOf(id, row.toString()))
    store.execSQL("INSERT INTO blobs (id, bytes) VALUES (?, ?)", arrayOf(id, file))
  }
}
