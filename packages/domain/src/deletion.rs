use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::sync::Kind;
use crate::{
    Attachment, DomainError, Label, Project, SavedFilter, Section, Task, TaskPatch, TimeEntry,
    Timestamp, tree,
};

#[derive(Clone, Copy, Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum DeletionKind {
    Task,
    Section,
    Project,
    Label,
    Filter,
}

#[derive(Debug, Default)]
pub struct DeletionData<'a> {
    pub projects: &'a [Project],
    pub joined_projects: &'a [String],
    pub sections: &'a [Section],
    pub tasks: &'a [Task],
    pub entries: &'a [TimeEntry],
    pub attachments: &'a [Attachment],
    pub labels: &'a [Label],
    pub filters: &'a [SavedFilter],
}

#[derive(Debug, thiserror::Error)]
pub enum DeletionError {
    #[error("This {0} no longer exists")]
    Missing(&'static str),
    #[error("The Inbox cannot be deleted")]
    Inbox,
    #[error("Only the owner can delete a shared project.")]
    SharedProject,
    #[error(transparent)]
    Invalid(#[from] DomainError),
}

#[derive(Default, Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DeletedRecords {
    pub tasks: Vec<String>,
    pub time_entries: Vec<String>,
    pub attachments: Vec<String>,
    pub sections: Vec<String>,
    pub projects: Vec<String>,
    pub labels: Vec<String>,
    pub filters: Vec<String>,
    pub views: Vec<String>,
}

impl DeletedRecords {
    pub fn records(&self) -> impl Iterator<Item = (Kind, &str)> {
        [
            (Kind::Tasks, &self.tasks),
            (Kind::TimeEntries, &self.time_entries),
            (Kind::Attachments, &self.attachments),
            (Kind::Sections, &self.sections),
            (Kind::Projects, &self.projects),
            (Kind::Labels, &self.labels),
            (Kind::Filters, &self.filters),
            (Kind::Views, &self.views),
        ]
        .into_iter()
        .flat_map(|(kind, ids)| ids.iter().map(move |id| (kind, id.as_str())))
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PlannedDeletion {
    pub name: String,
    pub deleted: DeletedRecords,
    pub changed_tasks: Vec<Task>,
}

pub fn plan(
    data: DeletionData<'_>,
    kind: DeletionKind,
    id: &str,
    now: Timestamp,
) -> Result<PlannedDeletion, DeletionError> {
    let mut deleted = DeletedRecords::default();
    let mut changed_tasks = Vec::new();
    let name = match kind {
        DeletionKind::Task => {
            let task = data
                .tasks
                .iter()
                .find(|row| row.id == id)
                .ok_or(DeletionError::Missing("task"))?;
            deleted.tasks = tree::subtree(data.tasks, id);
            &task.title
        }
        DeletionKind::Section => {
            let section = data
                .sections
                .iter()
                .find(|row| row.id == id)
                .ok_or(DeletionError::Missing("section"))?;
            deleted.sections.push(id.to_owned());
            deleted.tasks = data
                .tasks
                .iter()
                .filter(|task| task.section_id.as_deref() == Some(id))
                .map(|task| task.id.clone())
                .collect();
            &section.name
        }
        DeletionKind::Project => {
            let project = data
                .projects
                .iter()
                .find(|row| row.id == id)
                .ok_or(DeletionError::Missing("project"))?;
            if project.inbox {
                return Err(DeletionError::Inbox);
            }
            deleted.projects.push(id.to_owned());
            deleted
                .projects
                .extend(tree::subprojects(data.projects, id));
            let projects: HashSet<_> = deleted.projects.iter().collect();
            if data.joined_projects.iter().any(|id| projects.contains(id)) {
                return Err(DeletionError::SharedProject);
            }
            deleted.sections = data
                .sections
                .iter()
                .filter(|section| projects.contains(&section.project_id))
                .map(|section| section.id.clone())
                .collect();
            deleted.tasks = data
                .tasks
                .iter()
                .filter(|task| projects.contains(&task.project_id))
                .map(|task| task.id.clone())
                .collect();
            &project.name
        }
        DeletionKind::Label => {
            let label = data
                .labels
                .iter()
                .find(|row| row.id == id)
                .ok_or(DeletionError::Missing("label"))?;
            deleted.labels.push(id.to_owned());
            for task in data
                .tasks
                .iter()
                .filter(|row| row.labels.iter().any(|label| label == id))
            {
                let mut task = task.clone();
                let labels = task
                    .labels
                    .iter()
                    .filter(|label| *label != id)
                    .cloned()
                    .collect();
                task.apply(
                    TaskPatch {
                        labels: Some(labels),
                        ..TaskPatch::default()
                    },
                    now,
                )?;
                changed_tasks.push(task);
            }
            &label.name
        }
        DeletionKind::Filter => {
            let filter = data
                .filters
                .iter()
                .find(|row| row.id == id)
                .ok_or(DeletionError::Missing("filter"))?;
            deleted.filters.push(id.to_owned());
            deleted.views.push(format!("filter:{id}"));
            &filter.name
        }
    };
    if !deleted.tasks.is_empty() {
        let tasks: HashSet<_> = deleted.tasks.iter().collect();
        deleted.time_entries = data
            .entries
            .iter()
            .filter(|entry| tasks.contains(&entry.task_id))
            .map(|entry| entry.id.clone())
            .collect();
        deleted.attachments = data
            .attachments
            .iter()
            .filter(|file| tasks.contains(&file.task_id))
            .map(|file| file.id.clone())
            .collect();
    }
    Ok(PlannedDeletion {
        name: name.clone(),
        deleted,
        changed_tasks,
    })
}
