//! The Etebase server's MessagePack bodies (`api/v1`), field for field.

use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;

use crate::error::EtesyncError;

pub(super) fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    rmp_serde::to_vec_named(value).unwrap_or_default()
}

pub(super) fn decode<'a, T: Deserialize<'a>>(bytes: &'a [u8]) -> Result<T, EtesyncError> {
    rmp_serde::from_slice(bytes).map_err(|error| EtesyncError::format(error.to_string()))
}

#[derive(Serialize)]
pub(super) struct ChallengeIn<'a> {
    pub username: &'a str,
}

#[derive(Deserialize)]
pub(super) struct ChallengeOut {
    pub challenge: ByteBuf,
    pub salt: ByteBuf,
    pub version: u8,
}

#[derive(Serialize)]
pub(super) struct LoginResponse<'a> {
    pub username: &'a str,
    #[serde(with = "serde_bytes")]
    pub challenge: &'a [u8],
    pub host: &'a str,
    pub action: &'a str,
}

#[derive(Serialize)]
pub(super) struct Login<'a> {
    #[serde(with = "serde_bytes")]
    pub response: &'a [u8],
    #[serde(with = "serde_bytes")]
    pub signature: &'a [u8],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UserOut {
    pub username: String,
    pub encrypted_content: ByteBuf,
}

#[derive(Deserialize)]
pub(super) struct LoginOut {
    pub token: String,
    pub user: UserOut,
}

#[derive(Serialize)]
pub(super) struct User<'a> {
    pub username: &'a str,
    pub email: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Signup<'a> {
    pub user: User<'a>,
    #[serde(with = "serde_bytes")]
    pub salt: &'a [u8],
    #[serde(with = "serde_bytes")]
    pub login_pubkey: &'a [u8],
    #[serde(with = "serde_bytes")]
    pub pubkey: &'a [u8],
    #[serde(with = "serde_bytes")]
    pub encrypted_content: &'a [u8],
}

/// One revision of an item: its MAC (`uid`), encrypted metadata, and content chunks.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(super) struct Revision {
    pub uid: String,
    pub meta: ByteBuf,
    pub deleted: bool,
    pub chunks: Vec<(String, Option<ByteBuf>)>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Item {
    pub uid: String,
    pub version: u8,
    #[serde(default)]
    pub encryption_key: Option<ByteBuf>,
    pub content: Revision,
    /// The revision this one replaces, for the server's conflict check (`None` for a new item).
    #[serde(default)]
    pub etag: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CollectionOut {
    #[serde(default)]
    pub collection_type: Option<ByteBuf>,
    pub collection_key: ByteBuf,
    pub access_level: u32,
    pub item: Item,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CollectionIn<'a> {
    #[serde(with = "serde_bytes")]
    pub collection_type: &'a [u8],
    #[serde(with = "serde_bytes")]
    pub collection_key: &'a [u8],
    pub item: &'a Item,
}

#[derive(Deserialize)]
pub(super) struct Removed {
    pub uid: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CollectionList {
    pub data: Vec<CollectionOut>,
    #[serde(default)]
    pub stoken: Option<String>,
    pub done: bool,
    #[serde(default)]
    pub removed_memberships: Option<Vec<Removed>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ListMulti {
    pub collection_types: Vec<ByteBuf>,
}

#[derive(Deserialize)]
pub(super) struct ItemList {
    pub data: Vec<Item>,
    #[serde(default)]
    pub stoken: Option<String>,
    pub done: bool,
}

#[derive(Serialize)]
pub(super) struct Batch<'a> {
    pub items: Vec<&'a Item>,
    pub deps: Option<()>,
}

/// An item's metadata (`ItemMetadata`), the same for collections and items.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(super) struct Meta {
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}
