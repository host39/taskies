use std::fmt;
use std::str::FromStr;

use serde_json::Value;
use uuid::Uuid;

use crate::domains::sync::Kind;

/// Most people a list can be shared with, open invitations included.
pub const MAX_MEMBERS: usize = 50;
/// Longest username or email address an owner types, in characters.
pub const MAX_INVITED_AS: usize = 254;

#[derive(Debug)]
pub struct InventoryRecord {
    pub kind: Kind,
    pub id: String,
    pub seq: i64,
    pub updated_at: i64,
    pub data: Value,
}

#[derive(Debug)]
pub struct ListInventory {
    pub list: String,
    pub history: Uuid,
    pub boundary: i64,
    pub records: Vec<InventoryRecord>,
}

/// What an account may do in a list.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    /// The account the list belongs to: everything, including who else is in it.
    Owner,
    /// Reads and changes the tasks, subtasks and sections.
    Editor,
    /// Reads only.
    Viewer,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Editor => "editor",
            Self::Viewer => "viewer",
        }
    }

    /// Whether the role may change tasks, subtasks and sections.
    pub fn can_edit(self) -> bool {
        self != Self::Viewer
    }
}

impl fmt::Display for Role {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for Role {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "owner" => Ok(Self::Owner),
            "editor" => Ok(Self::Editor),
            "viewer" => Ok(Self::Viewer),
            other => Err(other.to_owned()),
        }
    }
}

/// A shared list as one account sees it.
#[derive(Clone, Debug, PartialEq)]
pub struct Share {
    pub owner: Uuid,
    /// The project id of the list.
    pub list: String,
    pub role: Role,
    /// The rsauth group whose key encrypts the list; `None` for a readable one.
    pub group: Option<String>,
    /// The accounts in the list or invited to it. Only its owner gets them.
    pub people: Vec<Uuid>,
}

/// What an account may do with a list it can reach.
#[derive(Clone, Debug, PartialEq)]
pub struct Access {
    pub owner: Uuid,
    pub role: Role,
    /// The owner's Inbox, which cannot be shared.
    pub inbox: bool,
    /// The rsauth group whose key encrypts the list; `None` for a readable one.
    pub group: Option<String>,
}

/// An account in a list.
#[derive(Clone, Debug, PartialEq)]
pub struct Member {
    pub user: Uuid,
    pub role: Role,
    /// What the owner typed to invite the account, while the invitation is open: the owner
    /// learns the account's name only once it joins.
    pub invited_as: Option<String>,
}

/// An open invitation, as the invited account sees it.
#[derive(Clone, Debug, PartialEq)]
pub struct Invitation {
    pub id: Uuid,
    pub owner: Uuid,
    /// The project id of the list.
    pub list: String,
    /// The project record of the list as its members get it.
    pub project: Value,
    pub role: Role,
}
