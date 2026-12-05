//! The caller's records, parsed into domain types.

use serde_json::Value;
use taskies_domain::defaults::Catalog;
use taskies_domain::{Label, Project, Section, Task, TaskDefaults};

use crate::error::ToolError;
use crate::record::Record;

/// The records of one user. Records that do not parse are skipped.
pub struct Data {
    pub projects: Vec<Project>,
    pub sections: Vec<Section>,
    pub labels: Vec<Label>,
    pub tasks: Vec<Task>,
    pub defaults: TaskDefaults,
    /// Time entries and attachments as `(kind, id, task id)`: deleted with their task.
    pub owned: Vec<(String, String, String)>,
}

impl Data {
    pub fn parse(records: &[Record]) -> Self {
        let mut data = Self {
            projects: Vec::new(),
            sections: Vec::new(),
            labels: Vec::new(),
            tasks: Vec::new(),
            defaults: TaskDefaults::default(),
            owned: Vec::new(),
        };
        for record in records {
            let Some(value) = &record.data else { continue };
            match record.kind.as_str() {
                "projects" => push(&mut data.projects, value),
                "sections" => push(&mut data.sections, value),
                "labels" => push(&mut data.labels, value),
                "tasks" => push(&mut data.tasks, value),
                "timeEntries" | "attachments" => {
                    if let Some(task) = value.get("taskId").and_then(Value::as_str) {
                        data.owned
                            .push((record.kind.clone(), record.id.clone(), task.to_owned()));
                    }
                }
                "settings" if record.id == "settings" => {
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

    pub fn project(&self, id: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.id == id)
    }

    pub fn task(&self, id: &str) -> Result<&Task, ToolError> {
        self.tasks
            .iter()
            .find(|task| task.id == id)
            .ok_or_else(|| ToolError::not_found("Task", id))
    }

    pub fn catalog(&self) -> Catalog<'_> {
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
