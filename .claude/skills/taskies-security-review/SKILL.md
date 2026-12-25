---
name: taskies-security-review
description: Review Taskies-specific security boundaries when changing or reviewing sensitive behavior.
---

# Taskies Security Review

Use the [DotMCP security review](https://github.com/atb00ker/dotmcp/blob/main/development/skills/security-check/SKILL.md) for scope, severity and follow-up. Read the [external records rule](../../rules/external-records.md) when changing sync or tools. Review the current code paths and verify the intended safeguards with disposable accounts, local fixtures and existing regression tests. Keep live credentials and account data out of fixtures and reports.

## Sync and Sharing

- Trace authorization from the authenticated account through the record's original list and its final destination. Check that edits, deletes, moves and repairs stay within that scope, including for overlapping record IDs and the device Inbox. Verify that related tasks, sections and other dependents stay with the correct list.
- Check that both plaintext records and opened encrypted records pass the same required-field, type, value and relationship checks before entering the workspace. An invalid, inaccessible or incomplete record should leave existing data intact and follow the documented skip or retry behavior. Verify that cursor and outbox changes agree with the records actually committed.
- Review parsing, filtering and search for Unicode and bounded input. Exercise accented and multibyte names and supported input limits in the parser tests. A rejected input should produce a useful error and leave the process and subsequent ordinary requests working.
- Compare record envelopes and permitted metadata with [End-to-End Encryption](../../../docs/e2ee.md) and [Backup](../../../docs/backup.md). Check that sensitive data stays in the scope allowed by the selected encryption mode. Verify the app's consent rules for ending encryption and the documented handling of current, replaced and retired state. Use the existing library and its verified interfaces.
- Trace failure and retry across restore, upload, download and move. Check what commits together, what remains available to retry, and how temporary files, quota reservations and partial metadata are cleaned up. Use throwaway storage to verify that an interrupted operation preserves existing records and files.

## Sessions and Connections

- For sign-in, follow the server address chosen by the user through the request, callback and saved session. Check token, file and AI data destinations in fixtures for two separately configured servers. Each server should receive only the credentials and data intended for it, and replacing a session should preserve the bound user and that user's pending work.
- Check where authorization is revalidated before committing a write when a session ends during a request. Include uploads and other long operations. Confirm that account-level limits, cancellation and timeouts bound browser and server work while unrelated accounts continue operating.
- Review credential storage and sign-out for the affected backend using the [sync design](../../../docs/sync.md). Check desktop and Android capabilities for the affected shell. Run `pnpm egress` for outbound-host changes and use the relevant live sync checks listed in [CLAUDE.md](../../../CLAUDE.md).

## MCP and AI Tools

- Review [MCP](../../../docs/mcp.md) in each affected mode. Verify normal sign-in and a permitted tool call in a browser for the hosted server. Check that visitors have separate authorization, session state and cached records. The standalone app syncs through the API. Desktop tools read local records. The [Copilot plugin](../../../docs/copilot.md) imports only `copilot.*`.
- Check which account data is visible to the model and where it goes. Treat user records, attachment text, server replies and model output as data. Authorize tool calls independently of that content, use the app's confirmation rules, and verify that refused actions write nothing.
