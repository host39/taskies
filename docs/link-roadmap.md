# App Link Roadmap

- [x] **L1**. Specify independent operation and the [integration contract](integrations.md) for #148.
- [ ] **L2**. Validate links on tasks and projects in the domain, API and generated bindings (#149).
- [ ] **L3**. Gate pairing, device credentials and exchange on both apps being enabled (#149 and host39/habits#4).
- [ ] **L4**. Connect the account controls, sync runner, status, navigation and unlink flow (#149).
- [ ] **L5**. Select habits and a project, reconcile schedules and verify completions in both directions (#129 and host39/habits#4).

| Step | Tier | Why | Depends On | Gate | Files |
| --- | --- | --- | --- | --- | --- |
| L1 | Astra and Sol | Define the shared interface | Independent APIs | Cross-check protocol, Markdown and links | `docs/` |
| L2 | Astra | Preserve both references | L1 | Domain and server rejection tests, bindings | `packages/domain`, `packages/wasm` |
| L3 | Astra | Keep accounts isolated | L1, L2 | API-only opt-in, revocation, encryption, no network when off | `apps/api`, `apps/web/src/sync` |
| L4 | Astra and Sol | Isolate link failures | L3 | Two devices, offline, retry, sign-out and removal | `apps/web` |
| L5 | Astra and Sol | Preserve exact history | L4 | One event and correct next date from either client | `packages/domain`, `apps/web`, Habits |

## How to Resume

Check current main, open PRs, CI and issue comments in both repositories. Continue the first unchecked step after its prerequisites pass. Habits #24 supplies the tested API baseline. Use it to develop the client before joint acceptance of #129 and host39/habits#4. Verify each service without a web deployment and with links disabled before testing an enabled pair. Keep #128 and the Milestones implementation separate.
