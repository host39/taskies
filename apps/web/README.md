# Taskies: Web

The Rsbuild and React Router app: the Taskies UI in the browser, and the same build inside every Tauri app ([Desktop](../desktop/README.md), [Android](../apk/README.md), [iOS](../ios/README.md)). Task rules come from `packages/domain` as WebAssembly through `@taskies/wasm`; API types come from `@taskies/contracts`.

| Command | Does |
| --- | --- |
| `make dev-web` | Runs the dev server on port 4000 |
| `pnpm --filter @taskies/web build` | Builds the app |

The app talks only to the servers a person connects ([docs/privacy.md](../../docs/privacy.md)).
