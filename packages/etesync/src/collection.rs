//! Task lists (collections of type `etebase.vtodo`) and their items: the bodies to list, make,
//! rename and write them, and reading what the server answers. Keys are passed as the account
//! key and each list's sealed key (`collectionKey`, Base64), as the caller stores them.

use rmpv::Value;
use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;

use crate::account::account_keys;
use crate::crypto::{Fill, Keys};
use crate::error::EtesyncError;
use crate::item::{self, Entry, VERSION};
use crate::sodium::{self, KEY_SIZE};
use crate::wire::{self, Batch, CollectionIn, CollectionList, ItemList, ListMulti, Meta};

/// The collection type of task lists, as every EteSync client writes it.
pub const TASKS: &str = "etebase.vtodo";

/// Collection types are padded to this size before they are sealed.
const TYPE_SIZE: usize = 32;

/// A task list, read.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "EtesyncList"))]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub uid: String,
    /// The revision of the list's own item (name, colour), for renames.
    pub etag: String,
    pub deleted: bool,
    #[serde(default)]
    pub name: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// The list's key sealed under the account key (Base64), to read and write its items.
    pub key: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_item: Option<String>,
    /// The user may only read the list.
    pub read_only: bool,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A page of `collection/list_multi/`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "EtesyncLists"))]
#[serde(rename_all = "camelCase")]
pub struct Lists {
    pub lists: Vec<List>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stoken: Option<String>,
    pub done: bool,
    /// Lists the user lost access to.
    pub removed: Vec<String>,
}

/// A page of `collection/<uid>/item/`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "EtesyncItems"))]
#[serde(rename_all = "camelCase")]
pub struct Items {
    pub items: Vec<Entry>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stoken: Option<String>,
    pub done: bool,
}

/// A body to send and the uid and new revision of what it writes.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct Upload {
    pub uid: String,
    pub etag: String,
    pub body: Vec<u8>,
}

/// What a list holds besides its items.
#[derive(Clone, Copy, Debug)]
pub struct Details<'a> {
    pub name: &'a str,
    pub color: Option<&'a str>,
    /// Milliseconds since the epoch.
    pub mtime: i64,
}

fn type_uid(account: &Keys) -> Result<Vec<u8>, EtesyncError> {
    let padded = sodium::pad(TASKS.as_bytes(), TYPE_SIZE);
    account.deterministic_encrypt(&padded[..TYPE_SIZE])
}

/// The body of `collection/list_multi/` for task lists.
pub fn list_body(account_key: &[u8; KEY_SIZE]) -> Result<Vec<u8>, EtesyncError> {
    let account = account_keys(account_key);
    Ok(wire::encode(&ListMulti {
        collection_types: vec![ByteBuf::from(type_uid(&account)?)],
    }))
}

/// Reads a page of task lists. A list that cannot be opened is returned with its `error`.
pub fn read_lists(account_key: &[u8; KEY_SIZE], bytes: &[u8]) -> Result<Lists, EtesyncError> {
    let account = account_keys(account_key);
    let kind = type_uid(&account)?;
    let page: CollectionList = wire::decode(bytes)?;
    let lists = page
        .data
        .into_iter()
        .filter(|out| {
            out.collection_type
                .as_deref()
                .is_none_or(|uid| *uid == *kind)
        })
        .map(|out| {
            let mut list = List {
                uid: out.item.uid.clone(),
                etag: out.item.content.uid.clone(),
                deleted: out.item.content.deleted,
                key: sodium::base64(&out.collection_key),
                // Access levels: 0 read-only, 1 admin, 2 read and write.
                read_only: out.access_level == 0,
                ..List::default()
            };
            let opened = item::collection_keys(&account, &out.collection_key, &kind)
                .and_then(|keys| item::keys(&keys, &out.item))
                .and_then(|keys| item::meta(&keys, &out.item))
                .and_then(|bytes| wire::decode::<Meta>(&bytes));
            match opened {
                Ok(meta) => {
                    list.name = meta.name.unwrap_or_default();
                    list.color = meta.color;
                    list.sealed_item = Some(sodium::base64(&wire::encode(&out.item)));
                }
                Err(error) => list.error = Some(error.to_string()),
            }
            list
        })
        .collect();
    Ok(Lists {
        lists,
        stoken: page.stoken,
        done: page.done,
        removed: page
            .removed_memberships
            .unwrap_or_default()
            .into_iter()
            .map(|removed| removed.uid)
            .collect(),
    })
}

fn list_keys(account_key: &[u8; KEY_SIZE], key: &str) -> Result<Keys, EtesyncError> {
    let account = account_keys(account_key);
    item::collection_keys(&account, &sodium::unbase64(key)?, &type_uid(&account)?)
}

fn meta(details: Details) -> Meta {
    Meta {
        name: Some(details.name.to_owned()),
        color: details.color.map(str::to_owned),
        mtime: Some(details.mtime),
        ..Meta::default()
    }
}

/// The body of `collection/` making a new task list. `key` in the answer is its sealed key.
pub fn create_body(
    account_key: &[u8; KEY_SIZE],
    details: Details,
    fill: Fill,
) -> Result<(Upload, String), EtesyncError> {
    let account = account_keys(account_key);
    let kind = type_uid(&account)?;
    let mut key = [0; KEY_SIZE];
    fill(&mut key);
    let sealed = account.encrypt(&key, &kind, fill);
    key.fill(0);
    let sealed = sealed?;
    let collection = item::collection_keys(&account, &sealed, &kind)?;
    let uid = item::new_uid(fill);
    let item = sealed_item(&collection, &uid, None, &meta(details), &[], false, fill)?;
    let body = wire::encode(&CollectionIn {
        collection_type: &kind,
        collection_key: &sealed,
        item: &item,
    });
    Ok((
        Upload {
            etag: item.content.uid.clone(),
            uid,
            body,
        },
        sodium::base64(&sealed),
    ))
}

/// The body of `collection/<uid>/item/transaction/` renaming or recolouring a list.
pub fn update_body(
    account_key: &[u8; KEY_SIZE],
    key: &str,
    stored_item: &str,
    details: Details,
    recolor: bool,
    fill: Fill,
) -> Result<Upload, EtesyncError> {
    let collection = list_keys(account_key, key)?;
    let previous: wire::Item = wire::decode(&sodium::unbase64(stored_item)?)?;
    let keys = item::keys(&collection, &previous)?;
    let bytes = item::meta(&keys, &previous)?;
    let Value::Map(mut metadata) = wire::decode::<Value>(&bytes)? else {
        return Err(EtesyncError::format("collection metadata is not a map"));
    };
    metadata.retain(|(field, _)| match field.as_str() {
        Some("name" | "mtime") => false,
        Some("color") if recolor => false,
        _ => true,
    });
    metadata.push((Value::from("name"), Value::from(details.name)));
    metadata.push((Value::from("mtime"), Value::from(details.mtime)));
    if recolor && let Some(color) = details.color {
        metadata.push((Value::from("color"), Value::from(color)));
    }
    let content = item::content(&keys, &previous)?;
    let item = sealed_item(
        &collection,
        &previous.uid,
        Some(&previous.content.uid),
        &Value::Map(metadata),
        &content,
        false,
        fill,
    )?;
    Ok(Upload {
        uid: previous.uid,
        etag: item.content.uid.clone(),
        body: wire::encode(&Batch {
            items: vec![&item],
            deps: None,
        }),
    })
}

/// Reads a page of a list's items.
pub fn read_items(
    account_key: &[u8; KEY_SIZE],
    key: &str,
    bytes: &[u8],
) -> Result<Items, EtesyncError> {
    let collection = list_keys(account_key, key)?;
    let page: ItemList = wire::decode(bytes)?;
    Ok(Items {
        items: page
            .data
            .iter()
            .map(|item| item::read(&collection, item))
            .collect(),
        stoken: page.stoken,
        done: page.done,
    })
}

/// Reads one item (`collection/<uid>/item/<item>/`).
pub fn read_item(
    account_key: &[u8; KEY_SIZE],
    key: &str,
    bytes: &[u8],
) -> Result<Entry, EtesyncError> {
    let collection = list_keys(account_key, key)?;
    let item: wire::Item = wire::decode(bytes)?;
    Ok(item::read(&collection, &item))
}

/// One item write.
#[derive(Clone, Copy, Debug)]
pub struct Write<'a> {
    /// The item's uid; `None` for a new item, which gets a random one.
    pub uid: Option<&'a str>,
    /// The revision this write replaces; `None` for a new item.
    pub etag: Option<&'a str>,
    /// The `VTODO` text; `None` deletes the item.
    pub content: Option<&'a str>,
    /// The item's name, the iCalendar `UID`.
    pub name: &'a str,
    /// Milliseconds since the epoch.
    pub mtime: i64,
}

/// The body of `collection/<uid>/item/transaction/` writing one item: the server refuses it
/// (409) when the item changed since `etag`.
pub fn item_body(
    account_key: &[u8; KEY_SIZE],
    key: &str,
    write: Write,
    fill: Fill,
) -> Result<Upload, EtesyncError> {
    let collection = list_keys(account_key, key)?;
    let uid = write.uid.map_or_else(|| item::new_uid(fill), str::to_owned);
    let meta = Meta {
        name: Some(write.name.to_owned()),
        mtime: Some(write.mtime),
        ..Meta::default()
    };
    let content = write.content.unwrap_or_default();
    let item = sealed_item(
        &collection,
        &uid,
        write.etag,
        &meta,
        content.as_bytes(),
        write.content.is_none(),
        fill,
    )?;
    Ok(Upload {
        etag: item.content.uid.clone(),
        body: wire::encode(&Batch {
            items: vec![&item],
            deps: None,
        }),
        uid,
    })
}

fn sealed_item<T: Serialize>(
    collection: &Keys,
    uid: &str,
    etag: Option<&str>,
    meta: &T,
    content: &[u8],
    deleted: bool,
    fill: Fill,
) -> Result<wire::Item, EtesyncError> {
    let mut item = wire::Item {
        uid: uid.to_owned(),
        version: VERSION,
        etag: etag.map(str::to_owned),
        ..wire::Item::default()
    };
    let keys = item::keys(collection, &item)?;
    item.content = item::seal(&keys, uid, meta, content, deleted, fill)?;
    Ok(item)
}
