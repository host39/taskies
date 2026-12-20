CREATE INDEX records_task_parent_idx ON records (user_id, (data ->> 'parentId'))
  WHERE kind = 'tasks' AND data ->> 'parentId' IS NOT NULL;
