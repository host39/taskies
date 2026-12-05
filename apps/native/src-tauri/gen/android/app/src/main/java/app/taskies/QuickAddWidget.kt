package app.taskies

import android.content.Context
import androidx.compose.ui.unit.dp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.provideContent
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.size

/** A one-cell button that opens the app with quick add (docs/widgets.md). */
class QuickAddWidget : GlanceAppWidget() {
  override suspend fun provideGlance(context: Context, id: GlanceId) {
    provideContent {
      Box(
        modifier = GlanceModifier
          .fillMaxSize()
          .clickable(actionStartActivity(WidgetData.open(context, "/inbox?add=1"))),
        contentAlignment = Alignment.Center,
      ) {
        Image(
          provider = ImageProvider(R.drawable.widget_add),
          contentDescription = context.getString(R.string.widget_add),
          modifier = GlanceModifier.size(48.dp),
        )
      }
    }
  }
}

class QuickAddReceiver : GlanceAppWidgetReceiver() {
  override val glanceAppWidget: GlanceAppWidget = QuickAddWidget()
}
