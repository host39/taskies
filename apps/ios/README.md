# Taskies: iOS

The Tauri 2 app for iOS ([ADR 005](../../docs/adr/005-cross-platform-stack.md)): the same web build in a system web view, with the shared SQLite store from [packages/native](../../packages/native/README.md) and scheduled reminder notifications (iOS keeps 64 pending, so the app hands it at most 50; [docs/reminders.md](../../docs/reminders.md)).

| Part | Where |
| --- | --- |
| Entry point | `src/lib.rs`: the `#[tauri::mobile_entry_point]`, plugins, the store, and the commands |
| Configuration | `tauri.conf.json` (identifier `app.taskies`), additions to `Info.plist` in `Info.ios.plist`, permissions in `capabilities/`, icons in `icons/ios` |

## Build

`make ipa` builds the unsigned `gen/apple/build/arm64/Taskies.ipa`. It needs a Mac with Xcode, and no Apple developer account. The first run writes the Xcode project to `gen/apple`, which is not committed. `pnpm --filter @taskies/ios tauri ios dev` runs the app in the simulator.

## Install

The app is distributed through [AltStore Classic](https://faq.altstore.io/altstore-classic/your-altstore) only, which signs it with the Apple Account of the person who installs it. There is no App Store or TestFlight build.

1. Set up AltStore Classic on the iPhone with AltServer on a computer.
2. Get the `.ipa`: from the [releases](https://github.com/host39/taskies/releases) (`taskies-<version>-ios-unsigned.ipa`), or as the `ios` artifact of a run of the **Desktop and mobile apps** workflow (signed in to GitHub, and unzipped).
3. In AltStore, open My Apps, tap +, and choose the file.

A free Apple Account can have three such apps active at once, AltStore included, and each stops opening after 7 days. AltStore refreshes them while the iPhone can reach AltServer. Installing a newer `.ipa` over the app keeps its data; deleting the app deletes it.

The first sync with a server at home makes iOS ask for access to the local network. Without it the app cannot reach that server.

## Continuous Integration

The `ios` job of the **Desktop and mobile apps** workflow builds the `.ipa`, then starts the app in an iPhone simulator and checks that it keeps running and shows text (`scripts/ios-smoke.sh`). It runs on `main`, on demand and for releases, and only while the Actions variable `IOS_BUILDS` is `true`.
