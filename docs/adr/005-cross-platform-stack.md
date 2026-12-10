# ADR-005: Cross-Platform Stack

## Status

Accepted

## Context

Taskies runs in the browser, on Linux (required), Windows and macOS, and on Android and iOS, and it must work fully offline with no server. Task behaviour (recurrence, the filter language, task defaults, the backup format) has to be identical everywhere, including on the self-hosted server and in the MCP tools. The project starts from the RustInit template, which brings a Rust (axum) API and a React web app.

## Decision

- **One shared domain in Rust.** The task rules live in one pure crate with no IO: callers pass in the clock and new ids, and store the results. It builds natively and for WebAssembly.
- **The web app runs the domain as WebAssembly.** A thin bindings crate exposes the domain to JavaScript, and a typed TypeScript wrapper (with types generated from the Rust structs) is the only way the web app calls it.
- **One React UI everywhere.** The desktop and mobile apps are Tauri 2 shells around the same web build, so every web feature reaches every platform. Small native pieces (Kotlin, Swift) cover what a web view cannot: Android widgets, exact alarms, notification actions.
- **One shell per platform.** `apps/desktop` (Linux, Windows, macOS), `apps/apk` (Android), and `apps/ios` are separate Tauri apps, each with its `tauri.conf.json`, capabilities, and plugins at the folder root (no `src-tauri`). The Rust they share (the SQLite store, its commands, app setup) is `packages/native`, which is also the root of their own Cargo workspace, so `tauri` and its plugins stay in step in one lock file. Packages never depend on apps (`make boundaries`).
- **Storage behind one interface.** The web app stores data in IndexedDB; the Tauri apps store it in SQLite. Both sit behind the same `Store` interface in the UI, and the local store is always the source of truth; sync backends work against it.
- **The server is Postgres only.** It uses rsauth for accounts, which runs on Postgres.

## Consequences

### Positive

- Rules are written and tested once, in Rust, and behave the same on every platform and on the server.
- UI work lands on all platforms at once.

### Negative

- The web build needs the `wasm32-unknown-unknown` target and a `wasm-bindgen` CLI that matches the pinned crate version (`make tools`).
- Values cross the WebAssembly boundary as plain objects, so every call copies its arguments; fine for single tasks, to be measured for bulk operations such as filtering thousands of tasks.

### Neutral

- The mobile UI runs inside a web view with a native-feeling phone layout; gestures and bottom sheets are built in React.

## Alternatives Considered

- **Dioxus or Slint for every platform:** all Rust, but a younger UI ecosystem and slower to reach the polish the project asks for.
- **Native Kotlin and Swift mobile apps:** the best mobile feel, at roughly three times the UI work.
- **Domain rules in TypeScript for the web:** simpler build, but the rules would be written twice (TypeScript and Rust for the server and MCP) and drift.
