---
name: taskies-security-review
description: Review Taskies-specific security boundaries when changing or reviewing sensitive behavior.
---

# Taskies Security Review

Use the [DotMCP security review](https://github.com/atb00ker/dotmcp/blob/main/development/skills/security-check/SKILL.md) for scope, common checks, severity and follow-up. Apply these checks to the affected areas.

- Review record envelopes and trust boundaries against [end-to-end encryption](../../../docs/e2ee.md) and [backup](../../../docs/backup.md). Verify that the server receives only the data that the selected encryption mode allows.
- Verify that shared record changes name their original list, including moves, deletions and automatic repairs. Test equal record ids in both joining orders with plaintext and encrypted lists. A change must never affect a different owner's copy or its subtasks.
- Check who ends encryption. A device that holds the key follows "no vault" only while the person turns encryption off on it (`turningOff` in `apps/web/src/sync/engine.ts`, never stored). In every other case it asks, also with the signed end of the key: let a server refuse the end, keep the statement, and show it later. `taskies-client` only ever stops.
- Check what a replaced key is still worth. The sharing key changes in the same request as the account's key. The sharing state opens with the current key only and never at a lower revision, in the app and in `packages/client`. Offer both a state under the old account key and a group signed by the old sharing key.
- Check that every sign-in is made for the address that the client itself sends to (`apps/web/src/sync/bind.ts`, `packages/client/src/signin.rs`): password proof, OpenID Connect nonce and WebAuthn challenge. Never take the address from an answer.
- Check that a session that ends during an upload or a held request stores nothing (`Session` in `packages/middleware/src/auth.rs`).
- Review the device storage of CalDAV and EteSync credentials against the [sync design](../../../docs/sync.md).
- Review [MCP](../../../docs/mcp.md) in each mode. The standalone app syncs through the API. The desktop server and SQLite store keep local records on the device. Review the [plugin for Copilot](../../../docs/copilot.md) against who can read what, and check that its module imports only `copilot.*`.
- Check the desktop and Android capability files for the affected shell. Run `pnpm egress` for outbound-host changes and use the relevant live sync checks listed in [CLAUDE.md](../../../CLAUDE.md).
