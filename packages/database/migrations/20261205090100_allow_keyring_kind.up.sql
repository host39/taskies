-- allow_keyring_kind: the end-to-end encryption keyring syncs as its own record kind
-- (docs/e2ee.md). It holds wrapped keys only; the server never sees a key. It runs after
-- allow_attachments, whose check would otherwise drop the kind again.

ALTER TABLE records DROP CONSTRAINT records_kind_check;

ALTER TABLE records ADD CONSTRAINT records_kind_check CHECK (kind IN (
  'projects', 'sections', 'labels', 'tasks', 'filters', 'views', 'settings', 'timeEntries',
  'attachments', 'keyring'
));
