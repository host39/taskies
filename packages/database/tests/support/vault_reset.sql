-- Two vaults with a shared list in each direction. The owner starts over while the
-- member keeps their account, records, backups and the exits for the lost list.
DO $$
DECLARE
  owner  uuid;
  member uuid;
BEGIN
  SELECT user_id INTO STRICT owner FROM auth.vaults ORDER BY user_id LIMIT 1;
  SELECT user_id INTO STRICT member FROM auth.vaults WHERE user_id <> owner;

  INSERT INTO records (user_id, kind, id, seq, updated_at, data) VALUES
    (owner, 'projects', 'one', nextval('records_seq'), 1, '{"shared": {}, "list": "one"}'),
    (owner, 'tasks', 'milk', nextval('records_seq'), 1, '{"shared": {}, "list": "one"}'),
    (member, 'projects', 'two', nextval('records_seq'), 1, '{"shared": {}, "list": "two"}');
  INSERT INTO list_members (owner_id, list_id, user_id, role, invited_as, accepted_at) VALUES
    (owner, 'one', member, 'editor', '', now()),
    (member, 'two', owner, 'viewer', '', now());
  INSERT INTO record_exits (user_id, kind, id, seq) VALUES (owner, 'tasks', 'old', nextval('records_seq'));
  INSERT INTO backups (user_id, id, created_at, size, trigger)
    SELECT user_id, gen_random_uuid(), now(), 5, 'manual' FROM auth.vaults;
  INSERT INTO backup_settings (user_id, minute, keep, weekday, schedule, zone)
    SELECT user_id, 0, 1, 0, 'daily', 'UTC' FROM auth.vaults;

  DELETE FROM auth.vaults WHERE user_id = owner;

  IF NOT EXISTS (SELECT FROM auth.users WHERE id = owner)
     OR EXISTS (SELECT FROM records WHERE user_id = owner)
     OR EXISTS (SELECT FROM list_members)
     OR EXISTS (SELECT FROM record_exits WHERE user_id = owner)
     OR EXISTS (SELECT FROM backups WHERE user_id = owner)
     OR EXISTS (SELECT FROM backup_settings WHERE user_id = owner) THEN
    RAISE EXCEPTION 'A reset must keep the login and remove all old vault data';
  END IF;
  IF NOT EXISTS (SELECT FROM records WHERE user_id = member AND id = 'two')
     OR NOT EXISTS (SELECT FROM backups WHERE user_id = member)
     OR NOT EXISTS (SELECT FROM backup_settings WHERE user_id = member)
     OR (SELECT count(*) FROM record_exits WHERE user_id = member AND id IN ('one', 'milk')) <> 2 THEN
    RAISE EXCEPTION 'A surviving member must keep their data and receive both list exits';
  END IF;
END;
$$;
