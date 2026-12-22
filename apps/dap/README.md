# Taskies: Desktop

The Tauri 2 app for Linux, Windows, and macOS ([ADR 005](../../docs/adr/005-cross-platform-stack.md)): the web app's UI in a system web view, with the data in SQLite instead of IndexedDB. Every web feature works the same here, since it is the same build of `apps/web`. The store and its commands are shared with the phone apps in [packages/native](../../packages/native/README.md).

| Part | Where |
| --- | --- |
| Entry point | `src/main.rs`: plugins, the store, the tray, and the commands |
| Tray and window | `src/tray.rs`: closing the window hides it; the tray shows a running timer and has Add task, Stop timer, and Quit |
| Quick capture | `src/capture.rs`: Ctrl+Shift+Space (Cmd+Shift+Space on macOS), the tray's Add task, or `taskies --capture` opens a centered capture window ([docs/capture.md](../../docs/capture.md)) |
| Reminders | `src/notify.rs`: notifications with Open, Complete, and Snooze on Linux ([docs/reminders.md](../../docs/reminders.md)); start on login with `tauri-plugin-autostart` (started with `--hidden`, it stays in the tray) |
| Outbound HTTP | `tauri-plugin-http`: `apps/web/src/native.ts` sends requests to other origins through the app, so CalDAV servers without CORS headers work |
| Configuration | `tauri.conf.json`, permissions in `capabilities/`, icons in `icons/` (drawn by `scripts/brand/build.mjs` from `icon.svg`) |

The data folder and the store file are described in [packages/native](../../packages/native/README.md#data).

## Linux Setup

Install the system libraries once (Debian and Ubuntu; see the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for other distributions):

```sh
sudo apt-get install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev file
```

A C compiler is needed as well (`build-essential`): the app's TLS (rustls on aws-lc-rs, which prefers the hybrid post-quantum key exchange X25519MLKEM768, `packages/native/src/tls.rs`, [privacy.md](../../docs/privacy.md#transport-security)) builds the AWS-LC C library. Android and iOS builds use the NDK's and Xcode's compilers, which already build the bundled SQLite; Windows x64 builds also need NASM, or `AWS_LC_SYS_PREBUILT_NASM=1`.

Then, from the repository root:

| Command | Does |
| --- | --- |
| `make dev-desktop` | Runs the web dev server (:4000) and the app around it, with hot reload |
| `make native-check` | rustfmt, Clippy, and the tests of every Tauri app and `packages/native` |
| `make desktop` | Builds the `.deb` and the AppImage into `packages/native/target/release/bundle/` |

CI (`.github/workflows/native.yml`) checks the apps on pull requests that touch them, the web app, or the domain, and builds both packages on the default branch; download them from the workflow run's artifacts. The packages are not signed yet.

## Tray

The tray needs a desktop with status icons: KDE, Xfce, Cinnamon, and GNOME with the AppIndicator extension. Without one, closing the window still hides it; start Taskies again to bring it back (a second launch shows the running window).

## Limits

- An email sign-in link opens in the browser; type the code from the mail into the app instead. OpenID Connect sign-in (Authelia) opens in the system browser and comes back to the app ([sync.md](../../docs/sync.md#openid-connect-in-the-apps)).
