use serde::{Deserialize, Serialize};

use crate::commands::{clean_color, clean_title, double_option};
use crate::defaults::TaskDefaults;
use crate::error::DomainError;
use crate::model::{Link, Project, Timestamp};

/// What a user enters to create a project.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewProject {
    pub name: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub parent_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub order: f64,
    /// The sync account (`docs/sync.md`); absent for a local project.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub account: Option<String>,
}

/// A change to a project. Absent fields stay as they are; `parentId: null` makes it top level.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatch {
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<String>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub parent_id: Option<Option<String>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<f64>,
    /// The project's task defaults. Outer `None`: unchanged. `Some(None)`: removed.
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<TaskDefaults>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub defaults: Option<Option<TaskDefaults>>,
}

impl NewProject {
    pub fn create(self, id: String, now: Timestamp) -> Result<Project, DomainError> {
        if self.parent_id.as_deref() == Some(id.as_str()) {
            return Err(DomainError::invalid(
                "parentId",
                "a project cannot contain itself",
            ));
        }
        Ok(Project {
            source_id: None,
            links: Vec::new(),
            id,
            name: clean_title("name", &self.name)?,
            parent_id: self.parent_id,
            color: clean_color(self.color.as_deref().unwrap_or_default())?,
            inbox: false,
            defaults: None,
            account: self.account.filter(|account| !account.is_empty()),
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
            source_id: None,
            links: Vec::new(),
            id,
            name: "Inbox".to_owned(),
            parent_id: None,
            color: String::new(),
            inbox: true,
            defaults: None,
            account: None,
            order: 0.0,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn rename(&mut self, name: &str, now: Timestamp) -> Result<(), DomainError> {
        self.apply(
            ProjectPatch {
                name: Some(name.to_owned()),
                ..ProjectPatch::default()
            },
            now,
        )
    }

    /// Checks a whole project, as it arrives in a sync push: a name, a palette colour, a parent
    /// other than itself (the Inbox has none), and clean task defaults. Cycles across several
    /// projects (`crate::tree::check_project`) stay with the apps.
    pub fn check(&self) -> Result<(), DomainError> {
        if let Some(id) = &self.source_id {
            crate::commands::check_source_id(id)?;
        }
        Link::check(&self.links)?;
        clean_title("name", &self.name)?;
        clean_color(&self.color)?;
        if let Some(parent_id) = &self.parent_id {
            if self.inbox {
                return Err(DomainError::invalid(
                    "parentId",
                    "the Inbox stays at the top level",
                ));
            }
            if *parent_id == self.id {
                return Err(DomainError::invalid(
                    "parentId",
                    "a project cannot contain itself",
                ));
            }
        }
        if let Some(defaults) = &self.defaults {
            defaults.clone().clean()?;
        }
        Ok(())
    }

    /// Applies a patch, all or nothing. The Inbox cannot become a sub-project. Cycles across
    /// several projects are checked by `crate::tree::check_project`.
    pub fn apply(&mut self, patch: ProjectPatch, now: Timestamp) -> Result<(), DomainError> {
        let mut next = self.clone();
        if let Some(name) = patch.name {
            next.name = clean_title("name", &name)?;
        }
        if let Some(parent_id) = patch.parent_id {
            if parent_id.is_some() && self.inbox {
                return Err(DomainError::invalid(
                    "parentId",
                    "the Inbox stays at the top level",
                ));
            }
            if parent_id.as_deref() == Some(self.id.as_str()) {
                return Err(DomainError::invalid(
                    "parentId",
                    "a project cannot contain itself",
                ));
            }
            next.parent_id = parent_id;
        }
        if let Some(color) = patch.color {
            next.color = clean_color(&color)?;
        }
        if let Some(order) = patch.order {
            next.order = order;
        }
        if let Some(defaults) = patch.defaults {
            next.defaults = defaults.map(TaskDefaults::clean).transpose()?;
        }
        next.updated_at = now;
        *self = next;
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
            ..NewProject::default()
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

    #[test]
    fn the_inbox_stays_at_the_top_level() {
        let mut inbox = Project::inbox("inbox".to_owned(), 1);
        let patch = ProjectPatch {
            parent_id: Some(Some("p1".to_owned())),
            ..ProjectPatch::default()
        };
        assert!(inbox.apply(patch, 2).is_err());
    }

    #[test]
    fn rejects_unknown_colors() {
        let input = NewProject {
            name: "Work".to_owned(),
            color: Some("#ff0000; x".to_owned()),
            ..NewProject::default()
        };
        assert!(input.create("p1".to_owned(), 1).is_err());
    }

    #[test]
    fn check_holds_the_project_rules() {
        let inbox = Project::inbox("inbox".to_owned(), 1);
        assert_eq!(inbox.check(), Ok(()));
        let mut nested = inbox.clone();
        nested.parent_id = Some("p1".to_owned());
        assert_eq!(
            nested.check(),
            Err(DomainError::invalid(
                "parentId",
                "the Inbox stays at the top level"
            ))
        );
        let mut project = NewProject {
            name: "Work".to_owned(),
            ..NewProject::default()
        }
        .create("p1".to_owned(), 1)
        .expect("valid");
        assert_eq!(project.check(), Ok(()));
        project.parent_id = Some("p1".to_owned());
        assert!(project.check().is_err());
        project.parent_id = None;
        project.color = "#ff0000".to_owned();
        assert!(project.check().is_err());
        project.color = "red".to_owned();
        project.name = " ".to_owned();
        assert!(project.check().is_err());
        project.name = "Work".to_owned();
        project.defaults = Some(TaskDefaults {
            priority: Some(9),
            ..TaskDefaults::default()
        });
        assert!(project.check().is_err());
    }
}
