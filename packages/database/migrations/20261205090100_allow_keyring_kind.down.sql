-- Reverts allow_keyring_kind: keyring records go first, then the kind leaves the check.

DELETE FROM records WHERE kind = 'keyring';

ALTER TABLE records DROP CONSTRAINT records_kind_check;

ALTER TABLE records ADD CONSTRAINT records_kind_check CHECK (kind IN (
  'projects', 'sections', 'labels', 'tasks', 'filters', 'views', 'settings', 'timeEntries',
  'attachments'
));
