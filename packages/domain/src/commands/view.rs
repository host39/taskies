use serde::{Deserialize, Serialize};

use crate::commands::{clean_color, clean_title};
use crate::error::DomainError;
use crate::filter;
use crate::model::{SavedFilter, Timestamp, ViewOptions};

/// Longest filter query, in characters.
pub const MAX_QUERY: usize = 2_000;

/// What a user enters to save a filter, or to change one (all fields replace the old ones).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct FilterInput {
    pub name: String,
    pub query: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub color: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub favorite: Option<bool>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub order: Option<f64>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub options: Option<ViewOptions>,
}

/// A query is saved only when it parses; the saved text is the user's, not the printed form.
fn clean_query(value: &str) -> Result<String, DomainError> {
    let query = value.trim();
    if query.is_empty() {
        return Err(DomainError::invalid("query", "must not be empty"));
    }
    if query.chars().count() > MAX_QUERY {
        return Err(DomainError::invalid(
            "query",
            format!("must be at most {MAX_QUERY} characters"),
        ));
    }
    filter::parse(query).map_err(|error| DomainError::invalid("query", error.message))?;
    Ok(query.to_owned())
}

impl FilterInput {
    pub fn create(self, id: String, now: Timestamp) -> Result<SavedFilter, DomainError> {
        Ok(SavedFilter {
            id,
            name: clean_title("name", &self.name)?,
            query: clean_query(&self.query)?,
            color: clean_color(self.color.as_deref().unwrap_or_default())?,
            favorite: self.favorite.unwrap_or(false),
            order: self.order.unwrap_or(0.0),
            options: self.options.unwrap_or_default(),
            created_at: now,
            updated_at: now,
        })
    }
}

impl SavedFilter {
    /// Checks a whole saved filter, as it arrives in a sync push: a name, a query that parses,
    /// and a palette colour.
    pub fn check(&self) -> Result<(), DomainError> {
        clean_title("name", &self.name)?;
        clean_query(&self.query)?;
        clean_color(&self.color)?;
        Ok(())
    }

    /// Replaces the user-editable fields, all or nothing.
    pub fn apply(&mut self, input: FilterInput, now: Timestamp) -> Result<(), DomainError> {
        let order = input.order.unwrap_or(self.order);
        let options = input
            .options
            .clone()
            .unwrap_or_else(|| self.options.clone());
        let mut next = input.create(self.id.clone(), self.created_at)?;
        next.order = order;
        next.options = options;
        next.updated_at = now;
        *self = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_only_queries_that_parse() {
        let input = FilterInput {
            name: "Work today".to_owned(),
            query: "(today | overdue) & #Work".to_owned(),
            ..FilterInput::default()
        };
        assert!(input.create("f1".to_owned(), 1).is_ok());

        let broken = FilterInput {
            name: "Broken".to_owned(),
            query: "today &".to_owned(),
            ..FilterInput::default()
        };
        let error = broken.create("f2".to_owned(), 1).expect_err("invalid");
        assert!(matches!(error, DomainError::Invalid { field: "query", .. }));
    }

    #[test]
    fn apply_keeps_order_and_options_when_absent() {
        let mut saved = FilterInput {
            name: "A".to_owned(),
            query: "p1".to_owned(),
            order: Some(3.0),
            ..FilterInput::default()
        }
        .create("f1".to_owned(), 1)
        .expect("valid");
        saved.options.show_completed = true;
        let change = FilterInput {
            name: "B".to_owned(),
            query: "p2".to_owned(),
            ..FilterInput::default()
        };
        saved.apply(change, 5).expect("valid");
        assert_eq!(
            (saved.name.as_str(), saved.order, saved.created_at),
            ("B", 3.0, 1)
        );
        assert!(saved.options.show_completed);
    }

    #[test]
    fn check_needs_a_query_that_parses() {
        let mut saved = FilterInput {
            name: "A".to_owned(),
            query: "p1".to_owned(),
            ..FilterInput::default()
        }
        .create("f1".to_owned(), 1)
        .expect("valid");
        assert_eq!(saved.check(), Ok(()));
        saved.query = "today &".to_owned();
        let error = saved.check().expect_err("invalid");
        assert!(matches!(error, DomainError::Invalid { field: "query", .. }));
        saved.query = "p1".to_owned();
        saved.name = String::new();
        assert!(saved.check().is_err());
    }
}
