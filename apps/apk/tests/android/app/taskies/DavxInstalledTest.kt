package app.taskies

import android.content.pm.PackageManager

import android.os.Bundle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Exercises the normal Taskies bridge with an installed Android provider and disposable list. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 35)
class DavxInstalledTest {
  private lateinit var args: Bundle
  private lateinit var bridge: DavxTasks
  private lateinit var account: String
  private lateinit var provider: DavxProvider
  private val list by lazy {
    val selected = await("DAVx⁵ did not create the disposable task list.") {
      bridge.lists(account).singleOrNull { it.account == account && it.name == LIST }
    }
    assertTrue("The fixture list is read-only.", selected.writable)
    selected
  }

  @Before
  fun selectFixture() {
    args = InstrumentationRegistry.getArguments()
    assumeTrue("The installed DAVx⁵ fixture is opt-in.", args.getString("taskiesDavxFixture") == "1")
    provider = when (requireNotNull(args.getString("provider"))) {
      "opentasks" -> DavxProvider.OpenTasks
      "jtx-board" -> DavxProvider.Jtx
      else -> error("Unknown fixture provider.")
    }
    account = requireNotNull(args.getString("account"))
    val resolver = InstrumentationRegistry.getInstrumentation().targetContext.contentResolver
    bridge = DavxTasks(resolver, provider)
  }

  @Test
  fun refusesToReadAfterProviderPermissionIsRevoked() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    for (permission in provider.permissions) {
      assertEquals(PackageManager.PERMISSION_DENIED, context.checkSelfPermission(permission))
    }
    assertThrows(SecurityException::class.java) { bridge.lists(account) }
  }

  @Test
  fun importsSeedAndCreatesWithoutDuplicatingOnRetry() {
    val seed = await("DAVx⁵ did not import the server seed task.") {
      bridge.tasks(account, list.id).singleOrNull { it.title == "Taskies DAVx Seed Task" }
    }
    assertEquals("Fixture notes for the installed provider test.", seed.notes)
    assertEquals(DUE, seed.due)
    assertEquals(REPEAT, seed.recurrence)
    val patch = mapOf(
      "title" to TITLE, "notes" to LOCAL_NOTES, "start" to START, "due" to DUE,
      "allDay" to false, "timezone" to "UTC", "recurrence" to REPEAT,
    )
    val created = bridge.write(account, list.id, null, null, patch, TOKEN)
    assertFalse(created.conflict)
    assertNotNull(created.id)
    val retried = bridge.write(account, list.id, null, null, patch, TOKEN)
    assertEquals(created.id, retried.id)
    assertEquals(1, bridge.tasks(account, list.id).count { it.uid == TOKEN })
  }

  @Test
  fun importsIndependentEditAndDeletesFromProvider() {
    val updated = await("The independent server edit did not reach the Android provider.") {
      bridge.tasks(account, list.id).singleOrNull { it.uid == TOKEN && it.notes == REMOTE_NOTES }
    }
    assertEquals(TITLE, updated.title)
    assertEquals(DUE, updated.due)
    assertEquals(REPEAT, updated.recurrence)
    assertFalse(bridge.write(account, list.id, updated.id, updated.revision, null, null).conflict)
    assertTrue(bridge.tasks(account, list.id).none { it.uid == TOKEN })
  }

  private fun <T : Any> await(problem: String, read: () -> T?): T {
    val deadline = android.os.SystemClock.elapsedRealtime() + 45_000
    do {
      read()?.let { return it }
      Thread.sleep(500)
    } while (android.os.SystemClock.elapsedRealtime() < deadline)
    throw AssertionError(problem)
  }

  private companion object {
    const val LIST = "Taskies DAVx Smoke Test"
    const val TITLE = "Taskies DAVx Bridge Task"
    const val TOKEN = "taskies-installed-davx-bridge"
    const val LOCAL_NOTES = "Created through the Taskies native bridge."
    const val REMOTE_NOTES = "Edited by an independent CalDAV client."
    const val REPEAT = "FREQ=WEEKLY"
    val START = Instant.parse("2027-01-07T15:00:00Z").toEpochMilli()
    val DUE = Instant.parse("2027-01-07T17:00:00Z").toEpochMilli()
  }
}
