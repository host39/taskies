-- baseline: the whole Taskies schema. Until 1.0.0 schema changes edit this file (issue #185).
--
-- Every owner and member references the vault. Starting over removes the old data and access
-- even though the login remains. Account deletion cascades through the same vault.
--
-- records: the records the Taskies API syncs (docs/sync.md, "Taskies API"). Each row is one
-- record of a device store as JSON; a deletion keeps its row as a tombstone (data null) so every
-- device learns about it. `seq` comes from one global sequence and is set on every write.
-- Attachment metadata is its own kind (the file bytes live in the blob store).

CREATE TABLE storage_installation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  id uuid NOT NULL
);

INSERT INTO storage_installation (id) VALUES (gen_random_uuid());

CREATE SEQUENCE records_seq AS bigint;

CREATE TABLE records (
  created_at timestamptz NOT NULL DEFAULT now(),
  seq        bigint      NOT NULL,
  updated_at bigint      NOT NULL,
  user_id    uuid        NOT NULL REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
  kind       text        NOT NULL CHECK (kind IN (
    'projects', 'sections', 'labels', 'tasks', 'filters', 'views', 'settings', 'timeEntries',
    'attachments'
  )),
  id         text        NOT NULL CHECK (char_length(id) BETWEEN 1 AND 200),
  data       jsonb,
  attachment_deleted_at bigint,
  paired_deletion jsonb  CHECK (paired_deletion IS NULL OR (
    kind = 'tasks' AND data IS NULL
    AND jsonb_typeof(paired_deletion -> 'kid') IS NOT DISTINCT FROM 'string'
    AND jsonb_typeof(paired_deletion -> 'sealed') IS NOT DISTINCT FROM 'string'
    AND paired_deletion - 'kid' - 'sealed' = '{}'::jsonb
  )),
  paired_receipt jsonb  CHECK (paired_receipt IS NULL OR (
    kind = 'tasks' AND data IS NOT NULL
    AND jsonb_typeof(paired_receipt -> 'kid') IS NOT DISTINCT FROM 'string'
    AND jsonb_typeof(paired_receipt -> 'sealed') IS NOT DISTINCT FROM 'string'
    AND paired_receipt - 'kid' - 'sealed' = '{}'::jsonb
  )),
  list_id    text GENERATED ALWAYS AS (CASE
    WHEN kind NOT IN ('projects', 'sections', 'tasks') THEN NULL
    WHEN data ? 'shared'                               THEN data ->> 'list'
    WHEN kind = 'projects'                             THEN data ->> 'id'
    ELSE data ->> 'projectId'
  END) STORED,
  group_id   text GENERATED ALWAYS AS (CASE
    WHEN kind = 'projects' AND data ? 'shared' THEN data ->> 'group'
  END) STORED,
  PRIMARY KEY (user_id, kind, id)
);

CREATE INDEX records_user_id_seq_idx ON records (user_id, seq);
CREATE INDEX records_list_idx ON records (user_id, list_id, seq) WHERE list_id IS NOT NULL;
CREATE INDEX records_live_kind_seq_idx ON records (user_id, kind, seq) WHERE data IS NOT NULL;

COMMENT ON COLUMN records.updated_at IS 'Client time of the change, in milliseconds since the epoch';
COMMENT ON COLUMN records.data IS 'The record as the device stores it; null for a deletion';
COMMENT ON COLUMN records.attachment_deleted_at IS 'Server time when this attachment deletion was first stored, in milliseconds since the epoch';
COMMENT ON COLUMN records.list_id IS 'The list (project id) of a live project, section or task; null for one that is encrypted for its account alone';
COMMENT ON COLUMN records.group_id IS 'The rsauth group whose key encrypts the list, on its project; null for a list the server can read';
COMMENT ON COLUMN records.paired_receipt IS 'Sealed Milestones occurrence receipt, retained across ordinary edits of a live task';
COMMENT ON COLUMN records.paired_deletion IS 'Sealed Milestones references and parent ID from the previous live leaf task; read-only grants omit it';

-- A removed RSAuth group does not free its identifier while the owning vault still exists.
CREATE TABLE list_groups (
  group_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
  list_id  text NOT NULL CHECK (char_length(list_id) BETWEEN 1 AND 200),
  UNIQUE (owner_id, list_id)
);

-- Charge the stored JSON size, the key and a fixed row cost. Tombstones
-- keep their key and may still carry paired deletion metadata.
CREATE TABLE record_usage (
  user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  bytes bigint NOT NULL CHECK (bytes >= 0)
);

-- Aggregate just the changed keys, once per statement and owner. An upsert
-- fires both triggers, each with its own set of rows. A cascading delete
-- must never reinsert the usage row of an account that no longer exists.
CREATE FUNCTION track_record_usage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE record_usage usage SET bytes = usage.bytes - removed.bytes
    FROM (
      SELECT user_id, sum(128 + octet_length(id) + coalesce(pg_column_size(data), 0)
                          + coalesce(pg_column_size(paired_deletion), 0)
                          + coalesce(pg_column_size(paired_receipt), 0)) AS bytes
      FROM old_records GROUP BY user_id
    ) removed WHERE usage.user_id = removed.user_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    -- The new transition table can contain JSON from before compression.
    -- Read the final sizes from the stored rows using their primary keys.
    INSERT INTO record_usage (user_id, bytes)
    SELECT user_id, sum(128 + octet_length(id) + coalesce(pg_column_size(records.data), 0)
                        + coalesce(pg_column_size(records.paired_deletion), 0)
                        + coalesce(pg_column_size(records.paired_receipt), 0))
    FROM new_records JOIN records USING (user_id, kind, id)
    GROUP BY user_id
    ON CONFLICT (user_id) DO UPDATE SET bytes = record_usage.bytes + EXCLUDED.bytes;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER records_inserted_usage AFTER INSERT ON records
REFERENCING NEW TABLE AS new_records FOR EACH STATEMENT EXECUTE FUNCTION track_record_usage();
CREATE TRIGGER records_updated_usage AFTER UPDATE ON records
REFERENCING OLD TABLE AS old_records NEW TABLE AS new_records
FOR EACH STATEMENT EXECUTE FUNCTION track_record_usage();
CREATE TRIGGER records_deleted_usage AFTER DELETE ON records
REFERENCING OLD TABLE AS old_records FOR EACH STATEMENT EXECUTE FUNCTION track_record_usage();

-- Shared lists (docs/sync.md, "Shared Lists"). list_members holds who the owner of a list invited
-- and who joined; the records of the list stay the owner's rows in records. record_exits holds
-- what an account could reach through a list and no longer can, which its devices pull as
-- deletions. The triggers write the exits, so no way of changing records or members skips them.

CREATE TABLE list_members (
  created_at  timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid        NOT NULL REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
  user_id     uuid        NOT NULL REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
  list_id     text        NOT NULL,
  role        text        NOT NULL CHECK (role IN ('editor', 'viewer')),
  invited_as  text        NOT NULL,
  CHECK (owner_id <> user_id),
  UNIQUE (owner_id, list_id, user_id)
);

-- Lists are found by project id alone, so an account never joins two with the same one.
CREATE UNIQUE INDEX list_members_joined_idx ON list_members (user_id, list_id)
  WHERE accepted_at IS NOT NULL;
CREATE INDEX list_members_user_id_idx ON list_members (user_id);

COMMENT ON COLUMN list_members.accepted_at IS 'When the account joined; null for an open invitation, which gives no access';
COMMENT ON COLUMN list_members.invited_as IS 'The username or email address the owner typed';

CREATE TABLE record_exits (
  seq     bigint NOT NULL,
  user_id uuid   NOT NULL REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
  kind    text   NOT NULL,
  id      text   NOT NULL,
  PRIMARY KEY (user_id, kind, id)
);

CREATE INDEX record_exits_user_id_seq_idx ON record_exits (user_id, seq);

-- Records left a list: deleted, moved to another one, or encrypted for the account alone. A list whose project record
-- goes is not shared any more. These run once per statement, over every row it changed, because a
-- project and its tasks usually go together and the tasks still need the members then.
CREATE FUNCTION leave_changed_lists() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO record_exits (user_id, kind, id, seq)
  SELECT member.user_id, before.kind, before.id, after.seq
  FROM before
  JOIN after USING (user_id, kind, id)
  JOIN list_members member ON member.owner_id = before.user_id AND member.list_id = before.list_id
  WHERE member.accepted_at IS NOT NULL AND before.list_id IS DISTINCT FROM after.list_id
  ON CONFLICT (user_id, kind, id) DO UPDATE SET seq = EXCLUDED.seq;
  DELETE FROM list_members member USING before JOIN after USING (user_id, kind, id)
  WHERE before.kind = 'projects' AND before.list_id IS DISTINCT FROM after.list_id
    AND member.owner_id = before.user_id AND member.list_id = before.list_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER records_changed
AFTER UPDATE ON records REFERENCING OLD TABLE AS before NEW TABLE AS after
FOR EACH STATEMENT EXECUTE FUNCTION leave_changed_lists();

-- Deletions run before each row, not after: deleting a vault cascades to its records and its
-- lists' members in one command, and either one still needs to see the other.
CREATE FUNCTION leave_deleted_list() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  recipient uuid;
  failed_constraint text;
BEGIN
  FOR recipient IN
    SELECT user_id FROM list_members
    WHERE owner_id = OLD.user_id AND list_id = OLD.list_id AND accepted_at IS NOT NULL
  LOOP
    BEGIN
      INSERT INTO record_exits (user_id, kind, id, seq)
      VALUES (recipient, OLD.kind, OLD.id, nextval('records_seq'))
      ON CONFLICT (user_id, kind, id) DO UPDATE SET seq = EXCLUDED.seq;
    EXCEPTION WHEN foreign_key_violation THEN
      GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
      -- The same cascade can be removing the recipient's vault.
      IF failed_constraint <> 'record_exits_user_id_fkey' THEN RAISE; END IF;
    END;
  END LOOP;
  IF OLD.kind = 'projects' THEN
    DELETE FROM list_members WHERE owner_id = OLD.user_id AND list_id = OLD.list_id;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER records_deleted
BEFORE DELETE ON records FOR EACH ROW WHEN (OLD.list_id IS NOT NULL)
EXECUTE FUNCTION leave_deleted_list();

-- A member left a list, or was removed: everything in it leaves with them. A deleted vault
-- has no device left to tell, even when the account remains.
CREATE FUNCTION leave_records() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  failed_constraint text;
BEGIN
  INSERT INTO record_exits (user_id, kind, id, seq)
  SELECT OLD.user_id, record.kind, record.id, nextval('records_seq')
  FROM records record
  WHERE record.user_id = OLD.owner_id AND record.list_id = OLD.list_id
  ON CONFLICT (user_id, kind, id) DO UPDATE SET seq = EXCLUDED.seq;
  RETURN OLD;
EXCEPTION WHEN foreign_key_violation THEN
  GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
  IF failed_constraint <> 'record_exits_user_id_fkey' THEN RAISE; END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER list_members_left
BEFORE DELETE ON list_members FOR EACH ROW WHEN (OLD.accepted_at IS NOT NULL)
EXECUTE FUNCTION leave_records();

-- Server backups (docs/backup.md, "Server Backups"). backup_settings holds each
-- user's schedule and the state of its runs; backups lists the stored backups, whose files live
-- in the backup storage (BACKUP_DIR), apart from the database. Deleting a vault deletes both
-- rows; the cleanup job then deletes the files.

CREATE TABLE backup_settings (
  next_at    timestamptz,
  failed_at  timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  minute     smallint    NOT NULL CHECK (minute BETWEEN 0 AND 1439),
  keep       smallint    NOT NULL CHECK (keep >= 1),
  weekday    smallint    NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  user_id    uuid        PRIMARY KEY REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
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
  user_id    uuid        NOT NULL REFERENCES auth.vaults (user_id) ON DELETE CASCADE,
  trigger    text        NOT NULL CHECK (trigger IN ('manual', 'scheduled', 'restore')),
  kid        text,
  counts     jsonb       NOT NULL DEFAULT '{}'
);

CREATE INDEX backups_user_id_created_at_idx ON backups (user_id, created_at DESC);

COMMENT ON COLUMN backups.size IS 'Bytes of the stored, encrypted file';
COMMENT ON COLUMN backups.kid IS 'Key id of the account''s end-to-end encryption when taken';
COMMENT ON COLUMN backups.counts IS 'Live records per kind when taken';
