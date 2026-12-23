---
name: taskies-security-review
description: Review Taskies-specific security boundaries when changing or reviewing sensitive behavior.
---

# Taskies Security Review

Use the [DotMCP security review](https://github.com/atb00ker/dotmcp/blob/main/development/skills/security-check/SKILL.md) for scope, common checks, severity and follow-up. Apply these checks to the affected areas.

- Review record envelopes and trust boundaries against [end-to-end encryption](../../../docs/e2ee.md) and [backup](../../../docs/backup.md). Verify that the server receives only the data that the selected encryption mode allows.
- Review the device storage of CalDAV and EteSync credentials against the [sync design](../../../docs/sync.md).
- Review [MCP](../../../docs/mcp.md) in each mode. The standalone app syncs through the API. The desktop server and SQLite store keep local records on the device. Review the [plugin for Copilot](../../../docs/copilot.md) against who can read what, and check that its module imports only `copilot.*`.
- Check the desktop, Android and iOS capability files for the affected shell. Run `pnpm egress` for outbound-host changes and use the relevant live sync checks listed in [CLAUDE.md](../../../CLAUDE.md).
