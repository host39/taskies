---
paths:
  - "apps/web/src/sync/**/*"
  - "packages/client/**/*"
  - "packages/tools/**/*"
---

# External Records and Tool Input

- Resolve account, owner and list from the authenticated context and verified local state. Keep record identity scoped to that context. A name, position or overlapping ID carries no authority to edit another record. Preserve the device Inbox and validate the original list before moving records or their dependents.
- Check external data before staging changes. Validate the envelope and its declared scope, then validate the decoded record's type, IDs, field values and relationships. Apply the same domain rules to opened encrypted data and plaintext. Keep failed or inaccessible records out of the workspace and follow the adapter's error and retry contract.
- Authorize reads and writes independently of text supplied by an account, integration or model. Pass only the context allowed for the selected account or view. Require explicit selection for an ambiguous destination and apply the existing confirmation rules before destructive tool writes.
- Keep work bounded at the input and transport boundaries. Preserve committed records when parsing, authorization, a request or storage fails. Update cursors and clear pending work only when the corresponding records have been handled as the sync contract requires.
- Use isolated fixtures and current regression tests from the [Taskies security review](../skills/taskies-security-review/SKILL.md). Keep private settings, credentials and record contents out of logs. Use the reviewed environment wrappers for configured integration checks and leave secret values undisclosed.
