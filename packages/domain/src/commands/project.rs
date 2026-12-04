use serde::{Deserialize, Serialize};

use crate::commands::clean_title;
use crate::error::DomainError;
use crate::model::{Project, Timestamp};

/// What a user enters to create a project.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewProject {
    pub name: String,
    #[serde(default)]
    pub order: f64,
}

impl NewProject {
    pub fn create(self, id: String, now: Timestamp) -> Result<Project, DomainError> {
        Ok(Project {
            id,
            name: clean_title("name", &self.name)?,
            inbox: false,
            order: self.order,
            created_at: now,
            updated_at: now,
        })
    }
}

impl Project {
    /// The Inbox every store starts with.
    pub fn inbox(id: String, now: Timestamp) -> Self {
        Self {
            id,
            name: "Inbox".to_owned(),
            inbox: true,
            order: 0.0,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn rename(&mut self, name: &str, now: Timestamp) -> Result<(), DomainError> {
        self.name = clean_title("name", name)?;
        self.updated_at = now;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_a_project_with_a_trimmed_name() {
        let input = NewProject {
            name: "  Work ".to_owned(),
            order: 2.0,
        };
        let project = input.create("p1".to_owned(), 10).expect("valid");
        assert_eq!(project.name, "Work");
        assert!(!project.inbox);
        assert_eq!(project.created_at, 10);
    }

    #[test]
    fn rejects_an_empty_name() {
        let input = NewProject::default();
        assert_eq!(
            input.create("p1".to_owned(), 10),
            Err(DomainError::invalid("name", "must not be empty"))
        );
    }
}
