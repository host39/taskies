-- Proof for the originating account's paired deletion lookup only.
-- Existing tombstones have no proof. Read-only grants omit this column.
ALTER TABLE records ADD COLUMN paired_deletion jsonb
    CHECK (paired_deletion IS NULL OR (kind = 'tasks' AND data IS NULL AND jsonb_typeof(paired_deletion -> 'links') IS NOT DISTINCT FROM 'array'));

COMMENT ON COLUMN records.paired_deletion IS 'Private Milestones references and parent ID from the previous live leaf task';
