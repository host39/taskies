//! Items and their revisions: the metadata and content encryption of Etebase
//! (`EncryptedItem`, `EncryptedRevision`). A collection is an item too, holding the list's name
//! and colour.

use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;

use crate::crypto::{COLLECTION, Fill, ITEM, Keys};
use crate::error::EtesyncError;
use crate::sodium::{self, Hasher};
use crate::wire::{self, Revision};

/// The item format this crate writes.
pub const VERSION: u8 = 1;

/// A task item, read: its content (the `VTODO` text) unless it is deleted.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "EtesyncItem"))]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub uid: String,
    /// The revision's uid, the item's ETag for conflict checks.
    pub etag: String,
    pub deleted: bool,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// Why the item could not be read, when it could not.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The keys of an item: its own encryption key when it has one, else derived from the uid.
pub(crate) fn keys(parent: &Keys, item: &wire::Item) -> Result<Keys, EtesyncError> {
    let key = match &item.encryption_key {
        Some(sealed) => sodium::key(&parent.decrypt(sealed, &[])?)?,
        None => parent.subkey(item.uid.as_bytes())?,
    };
    Ok(Keys::new(&key, ITEM))
}

/// The MAC a revision's metadata is sealed with: the deleted flag, the item's uid, and the hash
/// of the chunk uids.
pub(crate) fn revision_hash(
    keys: &Keys,
    uid: &str,
    revision: &Revision,
) -> Result<[u8; 32], EtesyncError> {
    let mut hasher = keys.hasher();
    hasher.update(&[u8::from(revision.deleted)]);
    hasher.update_with_length(uid.as_bytes());
    let mut chunks = Hasher::new(None);
    for (chunk, _) in &revision.chunks {
        chunks.update(&sodium::unbase64(chunk)?);
    }
    hasher.update(&chunks.finish());
    Ok(hasher.finish())
}

/// Checks a revision and opens its metadata.
pub(crate) fn meta(keys: &Keys, item: &wire::Item) -> Result<Vec<u8>, EtesyncError> {
    let revision = &item.content;
    let tag = sodium::unbase64(&revision.uid)?;
    let hash = revision_hash(keys, &item.uid, revision)?;
    sodium::unpad(&keys.decrypt_detached(&revision.meta, &tag, &hash)?)
}

/// Opens a revision's content: every chunk checked against its MAC, in the order its index
/// chunk gives when there are several.
pub(crate) fn content(keys: &Keys, item: &wire::Item) -> Result<Vec<u8>, EtesyncError> {
    let mut chunks = Vec::with_capacity(item.content.chunks.len());
    for (uid, data) in &item.content.chunks {
        let data = data
            .as_ref()
            .ok_or_else(|| EtesyncError::format("an item without its content"))?;
        let plain = sodium::unpad(&keys.decrypt(data, &[])?)?;
        if keys.mac(&plain).as_slice() != sodium::unbase64(uid)?.as_slice() {
            return Err(EtesyncError::crypto("a chunk does not match its MAC"));
        }
        chunks.push(plain);
    }
    if chunks.len() <= 1 {
        return Ok(chunks.pop().unwrap_or_default());
    }
    let header = chunks.pop().unwrap_or_default();
    let (order,): (Vec<usize>,) = wire::decode(&header)?;
    let mut out = Vec::new();
    for index in order {
        out.extend_from_slice(
            chunks
                .get(index)
                .ok_or_else(|| EtesyncError::format("a chunk index out of range"))?,
        );
    }
    Ok(out)
}

/// Seals a new revision of an item: the content as one chunk, then the metadata over it.
pub(crate) fn seal<T: Serialize>(
    keys: &Keys,
    uid: &str,
    meta: &T,
    content: &[u8],
    deleted: bool,
    fill: Fill,
) -> Result<Revision, EtesyncError> {
    let mut revision = Revision {
        deleted,
        ..Revision::default()
    };
    if !content.is_empty() {
        let mac = sodium::base64(&keys.mac(content));
        let padded = sodium::pad(content, sodium::padding(content.len()));
        revision
            .chunks
            .push((mac, Some(ByteBuf::from(keys.encrypt(&padded, &[], fill)?))));
    }
    let hash = revision_hash(keys, uid, &revision)?;
    let encoded = wire::encode(meta);
    let padded = sodium::pad(&encoded, encoded.len() + 1);
    let (tag, sealed) = keys.encrypt_detached(&padded, &hash, fill)?;
    revision.uid = sodium::base64(&tag);
    revision.meta = ByteBuf::from(sealed);
    Ok(revision)
}

/// A random uid for a new item or collection (24 bytes, Base64).
pub(crate) fn new_uid(fill: Fill) -> String {
    let mut bytes = [0; 24];
    fill(&mut bytes);
    sodium::base64(&bytes)
}

/// The keys of a collection from its sealed key (`collectionKey`) under the account key, bound
/// to its type.
pub(crate) fn collection_keys(
    account: &Keys,
    sealed: &[u8],
    kind: &[u8],
) -> Result<Keys, EtesyncError> {
    let key = sodium::key(&account.decrypt(sealed, kind)?)?;
    Ok(Keys::new(&key, COLLECTION))
}

/// Reads one item of a collection.
pub(crate) fn read(collection: &Keys, item: &wire::Item) -> Entry {
    let mut entry = Entry {
        uid: item.uid.clone(),
        etag: item.content.uid.clone(),
        deleted: item.content.deleted,
        ..Entry::default()
    };
    let opened = keys(collection, item).and_then(|keys| {
        meta(&keys, item)?;
        if item.content.deleted {
            return Ok(None);
        }
        let bytes = content(&keys, item)?;
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| EtesyncError::format("an item that is not text"))
    });
    match opened {
        Ok(content) => entry.content = content,
        Err(error) => entry.error = Some(error.to_string()),
    }
    entry
}
