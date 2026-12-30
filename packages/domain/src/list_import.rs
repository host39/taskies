//! Build list changes from authorized snapshots. The caller checks access and revisions at commit.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::commands::check_source_id;
use crate::sync::INBOX_ID;
use crate::sync::shared::{shared_project, shared_task};
use crate::tree::MAX_DEPTH;
use crate::{DomainError, Project, Section, Task};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct ListData {
    pub project: Project,
    pub sections: Vec<Section>,
    pub tasks: Vec<Task>,
}

fn invalid() -> DomainError {
    DomainError::invalid("sourceId", "the list contains inconsistent identities")
}

fn origin<'a>(id: &'a str, source_id: Option<&'a str>) -> &'a str {
    source_id.unwrap_or(id)
}

fn check_tree(tasks: &HashMap<&str, &Task>) -> Result<(), DomainError> {
    for task in tasks.values() {
        let mut current = *task;
        let mut depth = 1;
        while let Some(parent) = &current.parent_id {
            current = tasks.get(parent.as_str()).ok_or_else(invalid)?;
            depth += 1;
            if depth > MAX_DEPTH || current.section_id != task.section_id {
                return Err(DomainError::invalid(
                    "parentId",
                    "the lists have conflicting subtasks",
                ));
            }
        }
    }
    Ok(())
}

impl ListData {
    fn check(&self) -> Result<(), DomainError> {
        self.project.check()?;
        check_source_id(&self.project.id)?;
        if self.project.inbox
            || self.project.id == INBOX_ID
            || self.project.source_id.as_deref() == Some(INBOX_ID)
        {
            return Err(DomainError::invalid(
                "projectId",
                "the Inbox cannot be imported as a list",
            ));
        }
        let mut sections = HashSet::new();
        let mut origins = HashSet::new();
        for row in &self.sections {
            row.check()?;
            check_source_id(&row.id)?;
            if row.project_id != self.project.id
                || !sections.insert(&row.id)
                || !origins.insert(origin(&row.id, row.source_id.as_deref()))
            {
                return Err(invalid());
            }
        }
        let mut tasks = HashMap::new();
        origins.clear();
        for row in &self.tasks {
            row.check()?;
            check_source_id(&row.id)?;
            if row.project_id != self.project.id
                || tasks.insert(row.id.as_str(), row).is_some()
                || !origins.insert(origin(&row.id, row.source_id.as_deref()))
                || row
                    .section_id
                    .as_ref()
                    .is_some_and(|id| !sections.contains(id))
            {
                return Err(invalid());
            }
        }
        check_tree(&tasks)
    }

    fn ids(&self) -> impl Iterator<Item = &str> {
        std::iter::once((&self.project.id, &self.project.source_id))
            .chain(self.sections.iter().map(|row| (&row.id, &row.source_id)))
            .chain(self.tasks.iter().map(|row| (&row.id, &row.source_id)))
            .flat_map(|(id, source)| [id.as_str(), origin(id, source.as_deref())])
    }
}

/// Supply fresh IDs in source order. Copies start at the account root without private links.
pub fn copy_list(
    source: ListData,
    project_id: String,
    account: String,
    section_ids: Vec<String>,
    task_ids: Vec<String>,
) -> Result<ListData, DomainError> {
    if account.trim().is_empty() || source.ids().any(|id| id == project_id) {
        return Err(invalid());
    }
    let mut project = shared_project(source.project.clone());
    project.source_id.get_or_insert(project.id);
    project.id = project_id;
    project.account = Some(account);
    let destination = ListData {
        project,
        sections: Vec::new(),
        tasks: Vec::new(),
    };
    plan(source, destination, section_ids, task_ids)
}

/// Return the destination project and only rows to put. One candidate ID per source row
/// keeps allocation independent of which records win the timestamp comparison.
pub fn merge_list(
    source: ListData,
    destination: ListData,
    section_ids: Vec<String>,
    task_ids: Vec<String>,
) -> Result<ListData, DomainError> {
    let from = &source.project;
    let to = &destination.project;
    if from.id == to.id
        || from
            .account
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
        || from.account != to.account
        || origin(&from.id, from.source_id.as_deref()) != origin(&to.id, to.source_id.as_deref())
    {
        return Err(DomainError::invalid(
            "projectId",
            "choose distinct copies in the same account",
        ));
    }
    plan(source, destination, section_ids, task_ids)
}

fn plan(
    source: ListData,
    destination: ListData,
    section_ids: Vec<String>,
    task_ids: Vec<String>,
) -> Result<ListData, DomainError> {
    source.check()?;
    destination.check()?;
    if source.sections.len() != section_ids.len() || source.tasks.len() != task_ids.len() {
        return Err(invalid());
    }
    let mut ids: HashSet<_> = source.ids().chain(destination.ids()).collect();
    for id in section_ids.iter().chain(&task_ids) {
        check_source_id(id)?;
        if id == INBOX_ID || !ids.insert(id) {
            return Err(invalid());
        }
    }

    let project = destination.project;
    let existing: HashMap<_, _> = destination
        .sections
        .iter()
        .map(|row| (origin(&row.id, row.source_id.as_deref()), row))
        .collect();
    let mut section_map = HashMap::new();
    let mut sections = Vec::new();
    for (mut row, fresh) in source.sections.into_iter().zip(section_ids) {
        let previous = existing.get(origin(&row.id, row.source_id.as_deref()));
        let id = previous.map_or(fresh, |stored| stored.id.clone());
        section_map.insert(row.id.clone(), id.clone());
        if let Some(stored) = previous {
            if stored.updated_at >= row.updated_at {
                continue;
            }
            row.source_id.clone_from(&stored.source_id);
            row.created_at = stored.created_at;
        } else {
            row.source_id.get_or_insert(row.id);
        }
        row.id = id;
        row.project_id.clone_from(&project.id);
        sections.push(row);
    }
    let tasks = merge_tasks(
        source.tasks,
        &destination.tasks,
        &project.id,
        &section_map,
        task_ids,
    )?;
    Ok(ListData {
        project,
        sections,
        tasks,
    })
}

fn merge_tasks(
    source: Vec<Task>,
    destination: &[Task],
    project_id: &str,
    sections: &HashMap<String, String>,
    ids: Vec<String>,
) -> Result<Vec<Task>, DomainError> {
    let existing: HashMap<_, _> = destination
        .iter()
        .map(|row| (origin(&row.id, row.source_id.as_deref()), row))
        .collect();
    let mut mapped = HashMap::new();
    let mut changed = Vec::new();
    for (source_task, fresh) in source.into_iter().zip(ids) {
        let mut task = shared_task(source_task);
        if let Some(stored) = existing.get(origin(&task.id, task.source_id.as_deref())) {
            let source_id = std::mem::replace(&mut task.id, stored.id.clone());
            mapped.insert(source_id, task.id.clone());
            if stored.updated_at >= task.updated_at {
                continue;
            }
            task.source_id.clone_from(&stored.source_id);
            task.created_at = stored.created_at;
            task.labels.clone_from(&stored.labels);
            task.links.clone_from(&stored.links);
            task.reminders.clone_from(&stored.reminders);
            task.reminder_mode = stored.reminder_mode;
        } else {
            mapped.insert(task.id.clone(), fresh.clone());
            task.source_id.get_or_insert(task.id);
            task.id = fresh;
        }
        project_id.clone_into(&mut task.project_id);
        task.section_id = task.section_id.map(|id| sections[&id].clone());
        changed.push(task);
    }
    for task in &mut changed {
        task.parent_id = task.parent_id.take().map(|id| mapped[&id].clone());
    }
    let result = destination
        .iter()
        .chain(&changed)
        .map(|row| (row.id.as_str(), row))
        .collect();
    check_tree(&result)?;
    Ok(changed)
}
