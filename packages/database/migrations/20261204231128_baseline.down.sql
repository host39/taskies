-- baseline: revert everything the .up.sql file does.

DROP TABLE storage_installation;
DROP TABLE backups;
DROP TABLE backup_settings;
DROP TABLE record_exits;
DROP TABLE list_members;
DROP TABLE list_groups;
DROP TABLE records;
DROP TABLE record_usage;
DROP FUNCTION track_record_usage;
DROP FUNCTION leave_records;
DROP FUNCTION leave_changed_lists;
DROP FUNCTION leave_deleted_list;
DROP SEQUENCE records_seq;
