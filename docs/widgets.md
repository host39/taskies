# Home Screen Widgets

Issues #9 and #130. The Android app has two home screen widgets, a task list and a one-cell quick add button, and a Quick Settings tile. The widgets are Jetpack Glance widgets in the Android project (`apps/apk/gen/android`), fed by the web app that runs inside the Tauri app.

## Design

The widgets never apply task rules. Which tasks are due today, how a recurring task moves on, and how lists are ordered live in `taskies-domain` and reach the web app as WebAssembly; Kotlin cannot call them. So the app computes what each list shows and hands it to the widgets, and the widgets only draw it.

1. The web app computes a snapshot of its lists (`apps/web/src/widgets/snapshot.ts`) with the same view functions the pages use, and publishes it through the app's `widgets` plugin whenever the tasks change (one second after the last change), on start, and when the app comes back to the front.
2. The plugin (`WidgetPlugin.kt`) writes it to `widget.json` in the app's files folder (to a temporary file first, then renamed, so a widget never reads half a file) and redraws the widgets.
3. A widget reads `widget.json` and shows the list it was configured with.

| List | Holds |
| --- | --- |
| `today` | Overdue tasks, then the tasks due today, as the Today page orders them |
| `upcoming` | Overdue tasks, then the next 7 days by date, as the Upcoming page orders them |
| `inbox` | The Inbox's open top-level tasks, by section, without tasks that start later |
| A project id | The project's open top-level tasks, by section, without tasks that start later |

Each list carries at most 50 tasks, with `id`, `title`, `date`, `time`, `priority`, `project`, and `recurring`, and its `total`. The snapshot also carries `generated`, the local date it was computed for.

## Completing From a Widget

Ticking a task on a widget queues its id in `widget-pending.json` and hides it on every task list widget at once. The next time the app runs (on start, or when it comes back to the front), the web app takes the queue through the plugin's `pending` command and completes each task that still exists and is still open with the normal completion (`Workspace.toggleTask`), which uses the domain. A recurring task therefore moves to its next date and is never copied or crossed out. The app then publishes the lists again.

Until the app runs, a ticked task stays hidden on the widgets but is not completed: sync, reminders, and the app's other devices see it open. A recurring task shows its next date only after the app ran.

## Quick Capture

The quick add widget and the Quick Settings tile (Add task) open quick capture: one text field over the current screen, focused with the keyboard up, without starting the app. Enter (or the keyboard's done key) saves and closes it with a "Task saved" note; a tap outside or back closes it without saving. On a locked phone the tile asks to unlock first.

`CaptureActivity` cannot run the task rules either, so it only queues the text with the time it was typed in `widget-captured.json`. The web app takes the queue through the plugin's `captured` command and adds each text with the normal quick add (`apps/web/src/capture/capture.ts`): quick add syntax (`#Project @label p1 tomorrow`) is read as of when it was typed, and the rest comes from the normal defaults, so a plain title lands in the Inbox. It does so right away when the app is running in the background (the plugin's `captured` event), else on its next start or return to the front. The task then syncs like any other.

Until the app runs, captured text exists only on this phone and in no list.

## Opening the App

| Tap | Opens |
| --- | --- |
| The header | The list's page (`/today`, `/projects/<id>`) |
| A task | The list's page with the task open (`?task=<id>`) |
| The add button | The list's page with quick add open (`?add=1`), so the new task gets the list's defaults |

The widget starts `MainActivity` with the route in an intent extra. The activity keeps it (also from `onNewIntent` when the app was running), and the web app asks for it once with the plugin's `launch` command: on start, before the first render, and when the app comes back to the front. The shell (`components/Shell/Shell.tsx`) opens the task or quick add from the query and removes it from the address.

## Configuration

Adding a task list widget opens a list picker (`TaskListConfigActivity`) with the lists from `widget.json`, or Today, Upcoming, and Inbox before the app first ran. The choice is kept per widget in shared preferences, so several widgets can show different lists. Android 12 and newer can reconfigure a placed widget (long press, then the settings button). A widget whose project was deleted shows Today.

## Look

The widgets follow the system's light or dark mode through `GlanceTheme`, with dynamic colour (Material You) on Android 12 and newer. The checkbox takes the task's priority colour, an overdue date shows in the error colour, and the list resizes in both directions.

## Staying Current

- The app publishes after every change, so changes from sync and notification actions reach the widgets while the app runs. With a connected account, the [background sync](./sync.md#android-background-sync) also publishes, and takes ticks and quick captures, while the app is closed.
- The task list widget redraws every 30 minutes (`updatePeriodMillis`) and when the time zone or clock changes. Today hides tasks dated after the device's current date, so tasks due tomorrow never show early; this is display filtering only.
- After midnight, tasks that became due today appear only once the app published again, since only the app can decide which tasks are due.

## Files

| File | Role |
| --- | --- |
| `apps/web/src/widgets/snapshot.ts` | The lists, computed with the view functions; unit-tested |
| `apps/web/src/widgets/android.ts` | Publishing, the completion queue, and the launch route, started from `index.tsx` on Android only |
| `apps/apk/src/widgets.rs` | The `widgets` Tauri plugin, Android only: registers the Kotlin class |
| `apps/apk/build.rs` | The plugin's command permissions (`widgets:default`, granted in `capabilities/mobile.json`) |
| `apps/web/src/capture/capture.ts` | Captured text to tasks, with quick add syntax and the defaults; unit-tested |
| `gen/android/.../WidgetPlugin.kt` | The commands `publish`, `pending`, `captured`, and `launch`, and the `captured` event |
| `gen/android/.../WidgetData.kt` | The shared files, the capture queue, the launch route, the per-widget list choice, and redrawing |
| `gen/android/.../TaskListWidget.kt` | The task list widget, its receiver, and the tick action |
| `gen/android/.../QuickAddWidget.kt` | The quick add widget and its receiver |
| `gen/android/.../CaptureActivity.kt` | Quick capture: the field, Enter to save |
| `gen/android/.../CaptureTile.kt` | The Quick Settings tile |
| `gen/android/.../TaskListConfigActivity.kt` | The list picker |

## Limits

- Android only; iOS widgets need a WidgetKit extension.
- No tags, saved filters, or sync accounts as widget sources yet, and no options for completed tasks, subtasks, opacity, or font size.
- A list shows at most 50 tasks.
- The Kotlin code is compiled only in CI (the Android job of `.github/workflows/native.yml`), since building needs the Android SDK.
