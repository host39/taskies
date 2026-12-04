use serde::{Deserialize, Serialize};

use crate::commands::{clean_color, clean_title};
use crate::error::DomainError;
use crate::model::{Label, Section, Timestamp};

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
        })
    }
}

impl Label {
    pub fn rename(&mut self, name: &str, now: Timestamp) -> Result<(), DomainError> {
        self.name = clean_label(name)?;
        self.updated_at = now;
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
}
