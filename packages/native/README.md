# Taskies: Native

Shared Rust for the Tauri apps ([ADR 005](../../docs/adr/005-cross-platform-stack.md)): `apps/dca` (Linux, Windows, macOS) and `apps/apk` (Android). Each app is a thin shell that adds its platform's plugins and calls in here.

| Part | Where |
| --- | --- |
| Store | `src/store.rs`: the web app's `Store` port on SQLite; the web side is `apps/web/src/store/native.ts` |
| Store commands | `src/commands.rs`: `store_load`, `store_write`, `blob_*`, registered by every shell |
| Encryption keys | `src/keys.rs`: `key_load`, `key_save`, `key_remove` on the system's secret store ([e2ee.md](../../docs/e2ee.md#where-a-device-keeps-the-key)). Its test needs a Secret Service: `cargo test -p taskies-native keys -- --ignored` |
| Commands without a window | `src/headless.rs`: the store, key and HTTP commands for Android's background sync ([sync.md](../../docs/sync.md#android-background-sync)) |
| TLS | `src/tls.rs`: aws-lc-rs as the process TLS provider, preferring hybrid post-quantum key exchange, installed first by every shell |
| App setup | `src/lib.rs`: logging, opening the store in the app's data folder, showing the main window |

Platform code stays in its app: the tray, notifications, and start on login in `apps/dca`; widgets, alarms, and the Android project in `apps/apk`. This package never depends on an app (`pnpm boundaries`).

## Cargo Workspace

`Cargo.toml` here is also the workspace root of the Tauri apps (excluded from the repository's root workspace), because the Tauri crates need WebKitGTK or the Android NDK, which the API, the domain, and the web build do not. One `Cargo.lock` and one `target/` folder serve every shell, so the `tauri` version, its plugins, and the identifier (`app.taskies`) stay in step. `make native-check` runs rustfmt, Clippy, and the tests of the whole workspace; the root `make check` does not build it.

## Data

| Platform | Folder |
| --- | --- |
| Linux | `$XDG_DATA_HOME/app.taskies` (`~/.local/share/app.taskies`) |
| macOS | `~/Library/Application Support/app.taskies` |
| Windows | `%APPDATA%\app.taskies` |
| Android | The app's private data folder |

The folder holds `taskies.sqlite3` (records as the JSON the web app wrote, keyed by kind and id, and attachment bytes) and the web view's own caches. It is readable only by your account on Linux and macOS. On desktop, `src/credentials.rs` seals SQLite secret rows with RSAuth. A separate key in the system secret store protects this device's credentials. Account encryption keys have their own entries. Linux needs an unlocked Secret Service for credential access. Local tasks and the outbox remain available without one.

Android keeps its app-private SQLite credential rows until its keyring can confirm durable writes. It refuses to read or change credentials in a database marked as sealed. Android Keystore continues to protect account encryption keys.

Back up with the app's own backup (Settings), not by copying the file while the app runs.
