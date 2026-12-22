# Taskies: iOS

The Tauri 2 app for iOS ([ADR 005](../../docs/adr/005-cross-platform-stack.md)): the same web build in a system web view, with the shared SQLite store from [packages/native](../../packages/native/README.md) and scheduled reminder notifications (iOS keeps 64 pending, so the app hands it at most 50; [docs/reminders.md](../../docs/reminders.md)).

| Part | Where |
| --- | --- |
| Entry point | `src/lib.rs`: the `#[tauri::mobile_entry_point]`, plugins, the store, and the commands |
| Configuration | `tauri.conf.json` (identifier `app.taskies`), permissions in `capabilities/`, icons in `icons/ios` |

## Build

iOS needs a Mac with Xcode. From this folder, run `pnpm tauri ios init` once (it writes the Xcode project to `gen/apple`), then `pnpm tauri ios dev` or `pnpm tauri ios build` with your Apple team. The CI job that checks that the app's Rust code compiles for iOS is off until work on the iOS app starts; set the repository variable `IOS_BUILDS` to `true` to turn it on.
