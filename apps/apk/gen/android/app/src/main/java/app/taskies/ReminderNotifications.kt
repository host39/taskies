package app.taskies

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import android.os.SystemClock
import androidx.core.app.NotificationCompat

/** A presentation group for ordinary notices. The children stay individually actionable. */
internal object ReminderNotifications {
  const val GROUP = "app.taskies.reminders"
  private const val SUMMARY_TAG = "app.taskies.reminders.summary"
  private const val SUMMARY_ID = 1
  // API 24–25 report posted notifications without including queued posts.
  private const val POST_GRACE_MILLIS = 5_000L
  private val legacyPosts = mutableMapOf<Int, Long>()

  fun child(builder: NotificationCompat.Builder): NotificationCompat.Builder =
    builder.setGroup(GROUP).setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)

  @Synchronized
  fun post(context: Context, id: Int, notification: Notification) {
    val manager = context.getSystemService(NotificationManager::class.java)
    try {
      val grouped = notification.group == GROUP
      val legacy = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
      val before = if (!grouped || legacy) children(manager) else emptySet()
      manager.notify(id, notification)
      if (grouped) {
        if (legacy && id !in before && manager.areNotificationsEnabled()) {
          legacyPosts[id] = SystemClock.elapsedRealtime()
        }
        manager.notify(SUMMARY_TAG, SUMMARY_ID, summary(context))
      } else if (id in before) {
        removeEmptySummary(manager, setOf(id))
      }
    } catch (_: SecurityException) {
      // Notifications are not allowed; Settings, Reminders asks for them.
    }
  }

  fun cancel(context: Context, id: Int) = cancel(context, setOf(id))

  @Synchronized
  fun cancel(context: Context, ids: Set<Int>) {
    if (ids.isEmpty()) return
    val manager = context.getSystemService(NotificationManager::class.java)
    for (id in ids) manager.cancel(id)
    removeEmptySummary(manager, ids)
  }

  private fun removeEmptySummary(manager: NotificationManager, handled: Set<Int>) {
    legacyPosts.keys.removeAll(handled)
    // Android may still report pending cancellations. Never clear a summary with an unhandled child.
    if (children(manager).none { it !in handled }) manager.cancel(SUMMARY_TAG, SUMMARY_ID)
  }

  private fun children(manager: NotificationManager): Set<Int> {
    val visible = manager.activeNotifications.filter {
      it.tag == null && it.notification.group == GROUP
    }.mapTo(mutableSetOf()) { it.id }
    if (legacyPosts.isEmpty()) return visible
    val now = SystemClock.elapsedRealtime()
    legacyPosts.entries.removeAll { (id, posted) -> id in visible || now - posted >= POST_GRACE_MILLIS }
    return visible + legacyPosts.keys
  }

  private fun summary(context: Context): Notification {
    val open = PendingIntent.getActivity(context, SUMMARY_ID, WidgetData.open(context, "/today"),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    return NotificationCompat.Builder(context, Alarms.REMINDERS)
      .setSmallIcon(R.drawable.reminder_bell)
      .setContentTitle("Task Reminders")
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setGroup(GROUP)
      .setGroupSummary(true)
      .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
      .setSilent(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setContentIntent(open)
      .build()
  }
}
