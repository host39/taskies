# Quick Capture

Issues #130 and #131. Capturing a thought should not need the full app: type a title, press Enter, and the task is saved with the normal defaults. Quick add syntax works as in the app (`Call Sam tomorrow p1 #Work @phone`); anything not typed comes from the defaults, so a plain title lands in the Inbox. The task then syncs like any other.

| Surface | Opens | Where |
| --- | --- | --- |
| Android quick add widget | A focused field over the home screen | [widgets.md](./widgets.md#quick-capture) |
| Android Quick Settings tile (Add task) | The same field over the current screen | [widgets.md](./widgets.md#quick-capture) |
| Desktop shortcut, Ctrl+Shift+Space (Cmd+Shift+Space on macOS) | A centered capture window over everything | [Desktop](#desktop) |
| Desktop tray, Add task | The same window | [Desktop](#desktop) |
| `taskies --capture` | The same window, for a system shortcut | [Desktop](#desktop) |
| Browser and the app's own windows | Quick add (`q`), as before | `components/QuickAdd` |

Both platforms read the text with `addCaptured` (`apps/web/src/capture/capture.ts`), which runs the domain's quick add parser as of when the text was typed and adds the task through the workspace, so the task rules stay in `taskies-domain`.

When a capture contains only quick-add syntax, Taskies uses the typed text as its title and still applies the parsed fields.

## Desktop

A desktop retry after a delayed acknowledgement uses the same capture ID so the task is added once.

The desktop app (`apps/dca/src/capture.rs`) registers the global shortcut at start. It opens the capture window: borderless, always on top, centered, 600 by 80 pixels, with the field focused. The window is made on first use and hidden, not closed, afterwards.

1. Enter sends the text from the capture window to the main window (`capture` event). The capture window runs no workspace and opens no store; its capability (`capabilities/capture.json`) allows only events and hiding itself.
2. The main window, which runs while the app sits in the tray, adds the task (`apps/web/src/capture/desktop.ts`) and answers (`captured` event).
3. The capture window clears the field and hides. If no answer comes within five seconds (the app still starting) or the task was not saved, it says so and keeps the text.

Escape or clicking elsewhere hides the window and keeps the text for next time.

### Shortcut Limits

- Another app may already hold the shortcut; Taskies then logs `native.capture.shortcut.failed` and runs on without it. The tray's Add task still works.
- Wayland does not let apps register global shortcuts. Bind a shortcut in the desktop's own keyboard settings to `taskies --capture` instead: a second launch hands the argument to the running app, which opens the capture window.
- The shortcut cannot be changed yet.

## Other Surfaces

- The browser cannot register shortcuts outside its tab; quick add (`q`) is the capture there.
