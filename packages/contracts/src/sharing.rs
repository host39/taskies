//! Lists shared between accounts (`docs/sync.md`, "Shared Lists").

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::sync::StoredJson;

/// A shared list in a sync answer: one the caller joined, or one of their own with other people
/// in it or invited to it, or encrypted for a group.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct SharedList {
    /// The project id of the list.
    pub id: String,
    /// The caller's own: `owner`, `editor` or `viewer`.
    pub role: String,
    /// The account id of its owner.
    pub owner: String,
    /// The display name, supplied to the members who have joined this list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
    /// The user's unique username, supplied with the display name to joined members.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_username: Option<String>,
    /// The rsauth group whose key encrypts the list. Missing for one the server can read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// The account ids of the people in it or invited to it, for its owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people: Option<Vec<String>>,
}

/// `GET /api/v1/lists/{listId}/members` item: the owner first, then the others.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ListMember {
    /// The account id.
    pub id: String,
    /// The display name, or what the owner typed while the invitation is open.
    pub name: String,
    /// The joined account's unique username. Open invitations keep the entered handle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// `owner`, `editor` or `viewer`.
    pub role: String,
    /// `false` for an open invitation, which only the owner sees.
    pub joined: bool,
    /// Whether this is the caller.
    pub you: bool,
}

/// Looks up the recipient before inviting them.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FindPersonRequest {
    pub account: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct FoundPerson {
    pub id: String,
    pub name: String,
}

/// `POST /api/v1/lists/{listId}/members` body.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InviteMemberRequest {
    /// A username or a verified email address.
    pub account: String,
    /// `editor` or `viewer`.
    pub role: String,
    #[schema(value_type = String)]
    #[cfg_attr(test, ts(type = "string"))]
    pub id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Object)]
    #[cfg_attr(test, ts(type = "unknown"))]
    pub keys: Option<StoredJson>,
}

impl fmt::Debug for InviteMemberRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("InviteMemberRequest")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct InvitedMember {
    pub member: ListMember,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<SavedKeys>,
}

/// `POST /api/v1/lists/{listId}/members/{accountId}/remove` body.
#[derive(Clone, Default, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveMemberRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Object)]
    #[cfg_attr(test, ts(type = "unknown"))]
    pub keys: Option<StoredJson>,
}

impl fmt::Debug for RemoveMemberRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RemoveMemberRequest")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AbsentListMembers {
    #[schema(value_type = String)]
    #[cfg_attr(test, ts(type = "string"))]
    pub group: Uuid,
    #[schema(value_type = Vec<String>)]
    #[cfg_attr(test, ts(type = "string[]"))]
    pub people: Vec<Uuid>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CleanListKeysRequest {
    pub absent: Vec<AbsentListMembers>,
    #[schema(value_type = Object)]
    #[cfg_attr(test, ts(type = "unknown"))]
    pub keys: StoredJson,
}

impl fmt::Debug for CleanListKeysRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CleanListKeysRequest")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct RemovedMember {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<SavedKeys>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct SavedKeys {
    pub history: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub position: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
}

/// `PATCH /api/v1/lists/{listId}/members/{accountId}` body.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberRoleRequest {
    /// `editor` or `viewer`.
    pub role: String,
}

/// `GET /api/v1/invitations` item: a list the caller may join.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct ListInvitation {
    pub id: String,
    /// The project id of the list.
    pub list: String,
    /// The name of the list. Missing for an encrypted one, whose name is in `project`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The project record of an encrypted list, as its members get it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(type = "unknown"))]
    pub project: Option<Value>,
    /// The account id of its owner.
    pub owner: String,
    /// The display name of its owner.
    pub owner_name: String,
    /// The unique username of the account sending the invitation, when it still exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_username: Option<String>,
    /// `editor` or `viewer`.
    pub role: String,
}

/// Records of one visible list as read together at a Taskies record boundary.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ListInventory {
    pub group: String,
    pub list: String,
    pub feed: String,
    pub boundary: String,
    pub records: Vec<ListInventoryRecord>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ListInventoryRecord {
    pub kind: String,
    pub id: String,
    pub version: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
    pub data: Value,
}
