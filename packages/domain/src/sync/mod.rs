//! Sync accounts and membership (`docs/sync.md`, "Accounts").
//!
//! Every record the device stores belongs to at most one account: projects, sections, tasks,
//! time entries and attachments to the account of their top-level project, labels, saved filters, view
//! options and settings to the home account. The Inbox is always local. These functions say
//! which, so the web app's outbox and sync engine never decide it themselves.

mod revive;
pub(crate) mod shared;

use std::collections::{HashMap, HashSet};

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

pub use self::revive::{Revival, Revived, revive};
pub use self::shared::{Parts, join, join_incoming, list_of, member_view, shareable, split};

pub const PUSH_BODY_LIMIT: usize = 16 * 1024 * 1024;
pub const RECORD_DATA_LIMIT: usize = 256 * 1024;

pub const DEVICE_SETTINGS: [&str; 2] = ["homeAccount", "defaultAccount"];

/// The project reserved for the device Inbox.
pub const INBOX_ID: &str = "inbox";
use crate::attachment;
use crate::commands::clean_title;
use crate::error::DomainError;
use crate::model::{
    Account, AccountKind, Label, Project, SavedFilter, Section, Task, TimeEntry, Timestamp,
};

/// The store kinds that sync, as the web store and the Taskies API name them.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "RecordKind"))]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Projects,
    Sections,
    Labels,
    Tasks,
    Filters,
    Views,
    Settings,
    TimeEntries,
    Attachments,
}

impl Kind {
    pub const ALL: [Self; 9] = [
        Self::Projects,
        Self::Sections,
        Self::Labels,
        Self::Tasks,
        Self::Filters,
        Self::Views,
        Self::Settings,
        Self::TimeEntries,
        Self::Attachments,
    ];

    /// The store and wire name (`timeEntries`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Projects => "projects",
            Self::Sections => "sections",
            Self::Labels => "labels",
            Self::Tasks => "tasks",
            Self::Filters => "filters",
            Self::Views => "views",
            Self::Settings => "settings",
            Self::TimeEntries => "timeEntries",
            Self::Attachments => "attachments",
        }
    }

    /// The kind of a store name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == name)
    }

    /// Checks the identity and shape of a record read from another source.
    pub fn check_incoming(self, id: &str, data: &serde_json::Value) -> Result<(), String> {
        if data.get("id").and_then(serde_json::Value::as_str) != Some(id) {
            return Err("The record does not match the id in its envelope.".to_owned());
        }
        self.check(data)
    }

    /// Checks a plaintext record of this kind (`docs/sync.md`, "Domain Rules"): kinds with a
    /// domain type must deserialize into it and pass its rules (`Task::check` and the like),
    /// `views` and `settings` must be JSON objects. Every backend that stores records the
    /// device did not make runs it, so a record the apps would never make is refused.
    pub fn check(self, data: &serde_json::Value) -> Result<(), String> {
        match self {
            Self::Projects => rules(data, Project::check),
            Self::Sections => rules(data, Section::check),
            Self::Labels => rules(data, Label::check),
            Self::Tasks => rules(data, Task::check),
            Self::Filters => rules(data, SavedFilter::check),
            Self::TimeEntries => rules(data, TimeEntry::check),
            Self::Attachments => rules(data, attachment::check),
            Self::Views | Self::Settings => {
                if data.is_object() {
                    Ok(())
                } else {
                    Err("must be a JSON object".to_owned())
                }
            }
        }
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for Kind {
    type Err = String;

    /// The kind of a store name; an unknown name comes back as the error.
    fn from_str(name: &str) -> Result<Self, Self::Err> {
        Self::parse(name).ok_or_else(|| name.to_owned())
    }
}

fn rules<T: serde::de::DeserializeOwned>(
    data: &serde_json::Value,
    check: fn(&T) -> Result<(), DomainError>,
) -> Result<(), String> {
    let parsed = T::deserialize(data).map_err(|error| error.to_string())?;
    check(&parsed).map_err(|error| error.to_string())
}

/// A stored record, reduced to the links that decide its account. Other fields of the row
/// are ignored, so callers can pass whole rows.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub kind: Kind,
    pub id: String,
    /// The project of a section or task.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub project_id: Option<String>,
    /// The task of a time entry or an attachment.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub task_id: Option<String>,
}

/// A task's link to its project, the only part of a task membership needs.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TaskLink {
    pub id: String,
    pub project_id: String,
}

/// What membership looks at: the projects, the tasks' projects, and the home account.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Members {
    pub projects: Vec<Project>,
    #[serde(default)]
    pub tasks: Vec<TaskLink>,
    /// `settings.homeAccount`: the account labels, filters, views and settings follow.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub home: Option<String>,
}

/// `Members` indexed for lookups.
pub struct Index<'a> {
    projects: HashMap<&'a str, &'a Project>,
    tasks: HashMap<&'a str, &'a str>,
    home: Option<&'a str>,
}

impl fmt::Debug for Index<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Index")
            .field("projects", &self.projects.len())
            .field("tasks", &self.tasks.len())
            .finish_non_exhaustive()
    }
}

impl<'a> Index<'a> {
    pub fn new(members: &'a Members) -> Self {
        Self {
            projects: members
                .projects
                .iter()
                .map(|project| (project.id.as_str(), project))
                .collect(),
            tasks: members
                .tasks
                .iter()
                .map(|task| (task.id.as_str(), task.project_id.as_str()))
                .collect(),
            home: members.home.as_deref().filter(|home| !home.is_empty()),
        }
    }

    /// The account of a project: that of its top-level project; none for the Inbox, a local
    /// project, or one that is not known.
    pub fn project(&self, id: &str) -> Option<String> {
        let mut current = *self.projects.get(id)?;
        let mut seen = HashSet::from([current.id.as_str()]);
        while let Some(parent) = current
            .parent_id
            .as_deref()
            .and_then(|parent| self.projects.get(parent))
        {
            if !seen.insert(parent.id.as_str()) {
                break;
            }
            current = parent;
        }
        if current.inbox {
            return None;
        }
        current
            .account
            .clone()
            .filter(|account| !account.is_empty())
    }

    /// The account a record belongs to, or none when it stays on the device.
    pub fn account(&self, member: &Member) -> Option<String> {
        match member.kind {
            Kind::Projects => self.project(&member.id),
            Kind::Sections | Kind::Tasks => self.project(member.project_id.as_deref()?),
            Kind::TimeEntries | Kind::Attachments => {
                let task = member.task_id.as_deref()?;
                self.project(self.tasks.get(task)?)
            }
            Kind::Labels | Kind::Filters | Kind::Views | Kind::Settings => {
                self.home.map(str::to_owned)
            }
        }
    }
}

/// The account of each record, in order.
pub fn accounts(records: &[Member], members: &Members) -> Vec<Option<String>> {
    let index = Index::new(members);
    records.iter().map(|record| index.account(record)).collect()
}

/// Moves a top-level project, with its sub-projects, to an account (or makes it local with
/// `None`). Returns the projects that changed. Sub-projects follow their top-level project,
/// so they cannot move on their own, and the Inbox always stays local.
pub fn move_project(
    projects: &[Project],
    id: &str,
    account: Option<&str>,
    now: Timestamp,
) -> Result<Vec<Project>, DomainError> {
    let project = projects
        .iter()
        .find(|project| project.id == id)
        .ok_or_else(|| DomainError::invalid("projectId", "this project no longer exists"))?;
    if project.inbox {
        return Err(DomainError::invalid(
            "account",
            "the Inbox always stays local",
        ));
    }
    if project.parent_id.is_some() {
        return Err(DomainError::invalid(
            "account",
            "a sub-project follows its top-level project; move that one instead",
        ));
    }
    let account = account.filter(|account| !account.is_empty());
    let mut ids = HashSet::from([id]);
    // Sub-projects, to any depth: repeat until no project joins.
    loop {
        let before = ids.len();
        for project in projects {
            if project
                .parent_id
                .as_deref()
                .is_some_and(|parent| ids.contains(parent))
            {
                ids.insert(project.id.as_str());
            }
        }
        if ids.len() == before {
            break;
        }
    }
    Ok(projects
        .iter()
        .filter(|project| ids.contains(project.id.as_str()))
        .filter(|project| project.account.as_deref() != account)
        .map(|project| Project {
            account: account.map(str::to_owned),
            updated_at: now,
            ..project.clone()
        })
        .collect())
}

/// What a user enters to connect an account.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewAccount {
    pub kind: AccountKind,
    pub name: String,
    pub url: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub order: f64,
}

impl NewAccount {
    /// Checks the name and URL. The URL must be `https`, or `http` on the device itself
    /// (`localhost`, `127.0.0.1`), since credentials travel with every request.
    pub fn create(self, id: String, now: Timestamp) -> Result<Account, DomainError> {
        let url = if self.kind == AccountKind::Davx {
            if !self.url.trim().is_empty() {
                return Err(DomainError::invalid(
                    "url",
                    "DAVx⁵ uses an Android task provider",
                ));
            }
            String::new()
        } else {
            clean_url(&self.url)?
        };
        let username = self.username.unwrap_or_default().trim().to_owned();
        let basic = matches!(
            self.kind,
            AccountKind::Caldav | AccountKind::Etesync | AccountKind::Webdav
        );
        if basic && username.is_empty() {
            return Err(DomainError::invalid("username", "must not be empty"));
        }
        Ok(Account {
            id,
            kind: self.kind,
            name: clean_title("name", &self.name)?,
            url,
            username,
            state: serde_json::Value::Null,
            order: self.order,
            created_at: now,
            updated_at: now,
        })
    }
}

fn clean_url(value: &str) -> Result<String, DomainError> {
    let raw = value.trim();
    let invalid = || DomainError::invalid("url", "is not a web address");
    if raw.contains(['\\', '?', '#'])
        || raw.contains(char::is_whitespace)
        || raw.contains(char::is_control)
    {
        return Err(invalid());
    }
    let url = url::Url::parse(raw).map_err(|_| invalid())?;
    if raw.split_once("://").is_none_or(|(scheme, rest)| {
        !scheme.eq_ignore_ascii_case(url.scheme()) || rest.starts_with('/')
    }) || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid());
    }
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !(local && url.scheme() == "http") {
        return Err(DomainError::invalid(
            "url",
            "must use https:// (plain http is only allowed for localhost)",
        ));
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

#[cfg(test)]
mod tests;
