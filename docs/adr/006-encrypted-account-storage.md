# ADR-006: Encrypted Account Storage

## Status

Accepted

## Context

Taskies needs to sync records and files without storing readable task content. Authorized clients and jobs need a consistent way to open that content. Some people want access restricted to devices that they unlock themselves.

## Decision

Use one RSAuth vault and encrypted storage format for every Taskies account. Server access is the default. **Only My Devices** removes that access. Apply the same domain rules wherever a device or authorized job opens the content. Hold keys only for the authorized job or device session. Keep sync transport and access checks on identifiers, revisions and sharing metadata.

Install this schema on a fresh database. Each account starts with a vault and sharing key.

## Consequences

- Changing who can open an account leaves its data in the encrypted storage format.
- The operator must protect and back up the RSAuth server key separately from the database.
- Server-side functionality that needs task content requires access through a vault. [#347](https://github.com/host39/taskies/issues/347) tracks server-side Milestones edits.

## References

- [Taskies Account Encryption](../e2ee.md)
- [Data on the Server](../server-data.md)
- [RSAuth Integration Guide](https://github.com/atb00ker/rsauth/blob/b7aa224aa0af5b4dc905516bb3381390abc0a08e/docs/integration.md)
