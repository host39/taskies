# App Link Roadmap

- [x] **L1**. Specify independent operation and the [integration contract](integrations.md) for #148.
- [x] **L2**. Validate links on tasks and projects in the domain, API and generated bindings (#149).
- [x] **L3**. Gate pairing, device credentials and exchange on both apps being enabled (#149 and host39/habits#4).
- [x] **L4**. Connect the account controls, sync runner, status, navigation and unlink flow (#149).
- [x] **L5**. Select habits and a project, reconcile schedules and verify completions in both directions (#129 and host39/habits#4).

| Step | Tier | Why | Depends On | Gate | Files |
| --- | --- | --- | --- | --- | --- |
| L1 | Astra and Sol | Define the shared interface | Independent APIs | Cross-check protocol, Markdown and links | `docs/` |
| L2 | Astra | Preserve both references | L1 | Domain and server rejection tests, bindings | `packages/domain`, `packages/wasm` |
| L3 | Astra | Keep accounts isolated | L1, L2 | API-only opt-in, revocation, encryption, no network when off | `apps/api`, `apps/web/src/sync` |
| L4 | Astra and Sol | Isolate link failures | L3 | Two devices, offline, retry, sign-out and removal | `apps/web` |
| L5 | Astra and Sol | Preserve exact history | L4 | One event and correct next date from either client | `packages/domain`, `apps/web`, Habits |

## Verification

Run the paired test described in [Optional App Links](integrations.md#paired-api-test) after changes to either API. The Habits path uses the shared Taskies sync runner. So does Android's [background sync](sync.md#android-background-sync). Keep the planning adapter and #128 separate.
