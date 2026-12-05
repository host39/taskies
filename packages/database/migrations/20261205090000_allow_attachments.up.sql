-- allow_attachments: attachment metadata syncs as its own record kind (docs/sync.md). The file
-- bytes live in the blob store, not in the database.

ALTER TABLE records DROP CONSTRAINT records_kind_check;

ALTER TABLE records ADD CONSTRAINT records_kind_check CHECK (kind IN (
  'projects', 'sections', 'labels', 'tasks', 'filters', 'views', 'settings', 'timeEntries',
  'attachments'
));
