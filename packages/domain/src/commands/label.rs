use serde::{Deserialize, Serialize};

use crate::commands::{clean_color, clean_title};
use crate::error::DomainError;
use crate::model::{Label, Link, LinkApp, Section, Timestamp};

/// What a user enters to create a label.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewLabel {
    pub name: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub order: f64,
}

/// Label names are single words in quick add (`#errands`), so spaces are not allowed.
fn clean_label(name: &str) -> Result<String, DomainError> {
    let name = clean_title("name", name.trim_start_matches('#'))?;
    if name.chars().any(char::is_whitespace) {
        return Err(DomainError::invalid("name", "must not contain spaces"));
    }
    Ok(name)
}

impl NewLabel {
    pub fn create(self, id: String, now: Timestamp) -> Result<Label, DomainError> {
        Ok(Label {
            id,
            name: clean_label(&self.name)?,
            color: clean_color(self.color.as_deref().unwrap_or_default())?,
            order: self.order,
            created_at: now,
            updated_at: now,
            links: Vec::new(),
        })
    }
}

impl Label {
    pub fn rename(&mut self, name: &str, now: Timestamp) -> Result<(), DomainError> {
        self.name = clean_label(name)?;
        self.updated_at = now;
        Ok(())
    }

    /// Checks a whole label, as it arrives in a sync push: a one-word name and a palette colour.
    pub fn check(&self) -> Result<(), DomainError> {
        clean_label(&self.name)?;
        clean_color(&self.color)?;
        Link::check(&self.links)?;
        for (index, link) in self.links.iter().enumerate() {
            if link.app != LinkApp::Milestones
                || self.links[..index]
                    .iter()
                    .any(|other| other.server == link.server)
            {
                return Err(DomainError::invalid(
                    "links",
                    "select one Milestones label per server",
                ));
            }
        }
        Ok(())
    }

    pub fn recolor(&mut self, color: &str, now: Timestamp) -> Result<(), DomainError> {
        self.color = clean_color(color)?;
        self.updated_at = now;
        Ok(())
    }
}

/// What a user enters to create a section.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewSection {
    pub project_id: String,
    pub name: String,
    #[serde(default)]
    pub order: f64,
}

impl NewSection {
    pub fn create(self, id: String, now: Timestamp) -> Result<Section, DomainError> {
        if self.project_id.trim().is_empty() {
            return Err(DomainError::invalid("projectId", "must not be empty"));
        }
        Ok(Section {
            source_id: None,
            id,
            project_id: self.project_id,
            name: clean_title("name", &self.name)?,
            order: self.order,
            created_at: now,
            updated_at: now,
        })
    }
}

impl Section {
    /// Checks a whole section, as it arrives in a sync push: a project and a name.
    pub fn check(&self) -> Result<(), DomainError> {
        if let Some(id) = &self.source_id {
            crate::commands::check_source_id(id)?;
        }
        if self.project_id.trim().is_empty() {
            return Err(DomainError::invalid("projectId", "must not be empty"));
        }
        clean_title("name", &self.name)?;
        Ok(())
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
    fn label_names_drop_a_leading_hash_and_reject_spaces() {
        let label = NewLabel {
            name: "#errands".to_owned(),
            ..NewLabel::default()
        };
        assert_eq!(
            label.create("l1".to_owned(), 1).expect("valid").name,
            "errands"
        );

        let spaced = NewLabel {
            name: "two words".to_owned(),
            ..NewLabel::default()
        };
        assert!(spaced.create("l2".to_owned(), 1).is_err());
    }

    #[test]
    fn check_holds_label_and_section_rules() {
        let mut label = NewLabel {
            name: "errands".to_owned(),
            ..NewLabel::default()
        }
        .create("l1".to_owned(), 1)
        .expect("valid");
        assert_eq!(label.check(), Ok(()));
        label.name = "two words".to_owned();
        assert!(label.check().is_err());
        label.name = "errands".to_owned();
        label.color = "pink".to_owned();
        assert!(label.check().is_err());

        let mut section = NewSection {
            project_id: "p1".to_owned(),
            name: "Doing".to_owned(),
            ..NewSection::default()
        }
        .create("s1".to_owned(), 1)
        .expect("valid");
        assert_eq!(section.check(), Ok(()));
        section.name = String::new();
        assert!(section.check().is_err());
        section.name = "Doing".to_owned();
        section.project_id = " ".to_owned();
        assert!(section.check().is_err());
    }
}
