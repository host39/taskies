CREATE INDEX records_time_entry_task_idx
ON records (user_id, (data ->> 'taskId'), id COLLATE "C")
WHERE kind = 'timeEntries' AND data IS NOT NULL;
