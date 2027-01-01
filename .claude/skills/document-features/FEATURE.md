# Features

Replace the guidance and the illustrative example below with this product's verified behavior and approved requirements. Keep all applicable details in this file.

## Scope and Shared Rules

Identify supported roles, platforms, editions and optional integrations. Define product terms and shared rules once, including defaults, limits, permissions, data ownership and retention where applicable.

Use **Supported** for behavior verified in the current product and **Required** for approved outcomes still to deliver. Separate the two when they differ. Keep unresolved choices under Open Questions.

## Feature Index

| ID | Outcome | Status | Applies to |
| --- | --- | --- | --- |
| [F-001](#f-001-restore-a-deleted-note) | Restore a deleted note | Supported | Note owner on web and mobile |

## Notes

### F-001 Restore a deleted note

**Supported** on web and mobile. The owner can restore a note from the trash for 30 days after deletion. The deadline is exactly 720 hours after deletion, measured in UTC.

- **Starting state.** The note is in the owner's trash. Other users cannot see or restore it.
- **Action and result.** When the owner chooses Restore before the deadline, return the note with its contents and attachments to its original folder. If that folder was removed, put it in the owner's root folder. Remove the trash entry. Keep prior sharing grants revoked.
- **Failure and recovery.** At or after the deadline, refuse restoration and explain that the recovery period expired. If saving fails, leave the note in the trash and offer retry. Repeating a successful request creates no duplicate.
- **Acceptance examples.** A note deleted at 09:00 UTC on 1 June can be restored at 08:59 UTC on 1 July. At 09:00 UTC on 1 July restoration fails. Restoring after folder removal creates exactly one private note in the root folder.

For each additional outcome, specify who can do what, prerequisites, inputs, defaults, validation, observable results, state transitions, side effects, timing, errors, recovery and meaningful variations as applicable. Include machine-triggered behavior as well as human actions.

## Open Questions

List each unsettled decision, the affected feature IDs and what cannot be verified. Write "None" when settled.
