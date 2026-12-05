# Taskies Desktop and Mobile

The Tauri 2 apps ([ADR 005](../../docs/adr/005-cross-platform-stack.md)): the web app's UI in a system web view, with the data in SQLite instead of IndexedDB. Every web feature works the same here, since it is the same build of `apps/web`.

| Part | Where |
| --- | --- |
| Store | `src-tauri/src/store.rs`: the web app's `Store` port on SQLite; the web side is `apps/web/src/store/native.ts` |
| Store commands | `src-tauri/src/commands.rs` |
| Tray and window | `src-tauri/src/tray.rs`: closing the window hides it; the tray shows a running timer and has Stop timer and Quit |
| Reminders | `src-tauri/src/notify.rs`: notifications with Open, Complete, and Snooze on Linux ([docs/reminders.md](../../docs/reminders.md)); start on login with `tauri-plugin-autostart` (started with `--hidden`, it stays in the tray) |
| Outbound HTTP | `tauri-plugin-http`: `apps/web/src/native.ts` sends requests to other origins through the app, so CalDAV servers without CORS headers work |
| Configuration | `src-tauri/tauri.conf.json`, permissions in `src-tauri/capabilities/` |

The app is its own Cargo workspace (excluded from the root one), because the Tauri crates need WebKitGTK and other system libraries that the API and the web build do not. The root `make check` does not build it; `make native-check` does.

## Data

| Platform | Folder |
| --- | --- |
| Linux | `$XDG_DATA_HOME/app.taskies` (`~/.local/share/app.taskies`) |
| macOS | `~/Library/Application Support/app.taskies` |
| Windows | `%APPDATA%\app.taskies` |

The folder holds `taskies.sqlite3` (records as the JSON the web app wrote, keyed by kind and id, and attachment bytes) and the web view's own caches. It is readable only by your account on Linux and macOS. Sync credentials are in the store file, like in the browser's IndexedDB; moving them to the system keychain is planned. Back up with the app's own backup (Settings), not by copying the file while the app runs.

## Linux Setup

Install the system libraries once (Debian and Ubuntu; see the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for other distributions):

```sh
sudo apt-get install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev file
```

Then, from the repository root:

| Command | Does |
| --- | --- |
| `make dev-native` | Runs the web dev server (:4000) and the app around it, with hot reload |
| `make native-check` | rustfmt, Clippy, and the store tests |
| `make native` | Builds the `.deb` and the AppImage into `apps/native/src-tauri/target/release/bundle/` |

CI (`.github/workflows/native.yml`) checks the app on pull requests that touch it, the web app, or the domain, and builds both packages on the default branch; download them from the workflow run's artifacts. The packages are not signed yet.

## Tray

The tray needs a desktop with status icons: KDE, Xfce, Cinnamon, and GNOME with the AppIndicator extension. Without one, closing the window still hides it; start Taskies again to bring it back (a second launch shows the running window).

## Limits

- OpenID Connect sign-in (Authelia) needs a browser redirect to the web app and does not work in the app yet; use password or email sign-in. An email link opens in the browser; type the code from the mail into the app instead.
