-- create_records: the records the Taskies API syncs (docs/sync.md, "Taskies API"). Each row is one
-- record of a device store as JSON; a deletion keeps its row as a tombstone (data null) so every
-- device learns about it. `seq` comes from one global sequence and is set on every write.

CREATE SEQUENCE records_seq AS bigint;

CREATE TABLE records (
  created_at timestamptz NOT NULL DEFAULT now(),
  seq        bigint      NOT NULL,
  updated_at bigint      NOT NULL,
  user_id    uuid        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  kind       text        NOT NULL CHECK (kind IN (
    'projects', 'sections', 'labels', 'tasks', 'filters', 'views', 'settings', 'timeEntries'
  )),
  id         text        NOT NULL CHECK (char_length(id) BETWEEN 1 AND 200),
  data       jsonb,
  PRIMARY KEY (user_id, kind, id)
);

CREATE INDEX records_user_id_seq_idx ON records (user_id, seq);

COMMENT ON COLUMN records.updated_at IS 'Client time of the change, in milliseconds since the epoch';
COMMENT ON COLUMN records.data IS 'The record as the device stores it; null for a deletion';
