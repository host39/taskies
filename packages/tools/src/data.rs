//! The caller's records, parsed into domain types.

use serde_json::Value;
use taskies_domain::defaults::Catalog;
use taskies_domain::{
    Attachment, Label, Project, SavedFilter, Section, Task, TaskDefaults, TimeEntry,
};

use crate::error::ToolError;
use crate::record::Record;

/// The records of one user. Records that do not parse are skipped.
pub(crate) struct Data {
    pub projects: Vec<Project>,
    pub joined_projects: Vec<String>,
    pub sections: Vec<Section>,
    pub labels: Vec<Label>,
    pub tasks: Vec<Task>,
    pub filters: Vec<SavedFilter>,
    pub entries: Vec<TimeEntry>,
    pub attachments: Vec<Attachment>,
    pub defaults: TaskDefaults,
    /// The user's "allow parallel timers" setting.
    pub parallel: bool,
}

impl Data {
    pub(crate) fn parse(records: &[Record]) -> Self {
        let mut data = Self {
            projects: Vec::new(),
            joined_projects: Vec::new(),
            sections: Vec::new(),
            labels: Vec::new(),
            tasks: Vec::new(),
            filters: Vec::new(),
            entries: Vec::new(),
            attachments: Vec::new(),
            defaults: TaskDefaults::default(),
            parallel: false,
        };
        for record in records {
            let Some(value) = &record.data else { continue };
            match record.kind.as_str() {
                "projects" => {
                    push(&mut data.projects, value);
                    if record.joined {
                        data.joined_projects.push(record.id.clone());
                    }
                }
                "sections" => push(&mut data.sections, value),
                "labels" => push(&mut data.labels, value),
                "tasks" => push(&mut data.tasks, value),
                "filters" => push(&mut data.filters, value),
                "timeEntries" => push(&mut data.entries, value),
                "attachments" => push(&mut data.attachments, value),
                "settings" if record.id == "settings" => {
                    data.parallel = value
                        .get("parallelTimers")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if let Some(defaults) = value
                        .get("defaults")
                        .and_then(|defaults| serde_json::from_value(defaults.clone()).ok())
                    {
                        data.defaults = defaults;
                    }
                }
                _ => {}
            }
        }
        data
    }

    pub(crate) fn project(&self, id: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.id == id)
    }

    pub(crate) fn task(&self, id: &str) -> Result<&Task, ToolError> {
        self.tasks
            .iter()
            .find(|task| task.id == id)
            .ok_or_else(|| ToolError::not_found("Task", id))
    }

    /// The time entries and attachments of `tasks` as `(kind, id)`: deleted with them.
    pub(crate) fn owned(&self, tasks: &[String]) -> Vec<(&'static str, String)> {
        let entries = self
            .entries
            .iter()
            .filter(|entry| tasks.contains(&entry.task_id))
            .map(|entry| ("timeEntries", entry.id.clone()));
        let files = self
            .attachments
            .iter()
            .filter(|file| tasks.contains(&file.task_id))
            .map(|file| ("attachments", file.id.clone()));
        entries.chain(files).collect()
    }

    pub(crate) fn catalog(&self) -> Catalog<'_> {
        Catalog {
            projects: &self.projects,
            sections: &self.sections,
            labels: &self.labels,
        }
    }
}

fn push<T: serde::de::DeserializeOwned>(items: &mut Vec<T>, value: &Value) {
    if let Ok(item) = T::deserialize(value) {
        items.push(item);
    }
}
