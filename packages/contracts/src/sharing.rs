//! Lists shared between accounts (`docs/sync.md`, "Shared Lists").

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// A shared list in a sync answer: one the caller joined, or one of their own with other people
/// in it or invited to it.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SharedList {
    /// The project id of the list.
    pub id: String,
    /// The caller's own: `owner`, `editor` or `viewer`.
    pub role: String,
}

/// `GET /api/v1/lists/{listId}/members` item: the owner first, then the others.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ListMember {
    /// The account id.
    pub id: String,
    /// The display name, or what the owner typed while the invitation is open.
    pub name: String,
    /// `owner`, `editor` or `viewer`.
    pub role: String,
    /// `false` for an open invitation, which only the owner sees.
    pub joined: bool,
    /// Whether this is the caller.
    pub you: bool,
}

/// `POST /api/v1/lists/{listId}/members` body.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InviteMemberRequest {
    /// A username or a verified email address.
    pub account: String,
    /// `editor` or `viewer`.
    pub role: String,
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
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ListInvitation {
    pub id: String,
    /// The name of the list.
    pub list: String,
    /// The display name of its owner.
    pub owner: String,
    /// `editor` or `viewer`.
    pub role: String,
}
