-- baseline: the whole Taskies schema. Until 1.0.0 schema changes edit this file (issue #185).
--
-- records: the records the Taskies API syncs (docs/sync.md, "Taskies API"). Each row is one
-- record of a device store as JSON; a deletion keeps its row as a tombstone (data null) so every
-- device learns about it. `seq` comes from one global sequence and is set on every write.
-- Attachment metadata is its own kind (the file bytes live in the blob store), and so is the
-- end-to-end encryption keyring, a sealed "off" record without key material (docs/e2ee.md).

CREATE SEQUENCE records_seq AS bigint;

CREATE TABLE records (
  created_at timestamptz NOT NULL DEFAULT now(),
  seq        bigint      NOT NULL,
  updated_at bigint      NOT NULL,
  user_id    uuid        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  kind       text        NOT NULL CHECK (kind IN (
    'projects', 'sections', 'labels', 'tasks', 'filters', 'views', 'settings', 'timeEntries',
    'attachments', 'keyring'
  )),
  id         text        NOT NULL CHECK (char_length(id) BETWEEN 1 AND 200),
  data       jsonb,
  paired_deletion jsonb  CHECK (paired_deletion IS NULL OR (
    kind = 'tasks' AND data IS NULL
    AND jsonb_typeof(paired_deletion -> 'links') IS NOT DISTINCT FROM 'array'
  )),
  PRIMARY KEY (user_id, kind, id)
);

CREATE INDEX records_user_id_seq_idx ON records (user_id, seq);
CREATE INDEX records_task_parent_idx ON records (user_id, (data ->> 'parentId'))
  WHERE kind = 'tasks' AND data ->> 'parentId' IS NOT NULL;
CREATE INDEX records_time_entry_task_idx ON records (user_id, (data ->> 'taskId'), id COLLATE "C")
  WHERE kind = 'timeEntries' AND data IS NOT NULL;

COMMENT ON COLUMN records.updated_at IS 'Client time of the change, in milliseconds since the epoch';
COMMENT ON COLUMN records.data IS 'The record as the device stores it; null for a deletion';
COMMENT ON COLUMN records.paired_deletion IS 'Private Milestones references and parent ID from the previous live leaf task; read-only grants omit it';

-- Server backups (docs/backup.md, "Server Backups"). backup_settings holds each
-- user's schedule and the state of its runs; backups lists the stored backups, whose files live
-- in the backup storage (BACKUP_DIR), apart from the database. Deleting a user deletes both
-- rows; the cleanup job then deletes the files.

CREATE TABLE backup_settings (
  next_at    timestamptz,
  failed_at  timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  minute     smallint    NOT NULL CHECK (minute BETWEEN 0 AND 1439),
  keep       smallint    NOT NULL CHECK (keep >= 1),
  weekday    smallint    NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  user_id    uuid        PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  schedule   text        NOT NULL CHECK (schedule IN ('off', 'daily', 'weekly')),
  zone       text        NOT NULL,
  error      text
);

CREATE INDEX backup_settings_next_at_idx ON backup_settings (next_at) WHERE next_at IS NOT NULL;

COMMENT ON COLUMN backup_settings.minute IS 'Time of day of a scheduled run, minutes after midnight in zone';
COMMENT ON COLUMN backup_settings.weekday IS 'Day of a weekly run: 0 is Monday';
COMMENT ON COLUMN backup_settings.zone IS 'IANA time zone name';

CREATE TABLE backups (
  created_at timestamptz NOT NULL,
  size       bigint      NOT NULL CHECK (size >= 0),
  id         uuid        PRIMARY KEY,
  user_id    uuid        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  trigger    text        NOT NULL CHECK (trigger IN ('manual', 'scheduled', 'restore')),
  kid        text,
  counts     jsonb       NOT NULL DEFAULT '{}'
);

CREATE INDEX backups_user_id_created_at_idx ON backups (user_id, created_at DESC);

COMMENT ON COLUMN backups.size IS 'Bytes of the stored, encrypted file';
COMMENT ON COLUMN backups.kid IS 'Key id of the account''s end-to-end encryption when taken';
COMMENT ON COLUMN backups.counts IS 'Live records per kind when taken';
