//! Sync plans for an account folder: pure functions from the stored state and what the server
//! said to what to fetch, store, delete and upload. The caller does the HTTP and keeps
//! [`State`] in the account's `state`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use taskies_caldav::dav::{Multistatus, canonical};
use taskies_domain::sync::Kind;

use crate::layout::{file, folder};
use crate::record::{Record, decode, encode};

/// What the device knows about the account folder: whether its folders exist, and the ETag
/// and record of every file it has read or written.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavState"))]
#[serde(rename_all = "camelCase")]
pub struct State {
    /// The folders of [`crate::folders`] were made.
    #[serde(default)]
    pub ready: bool,
    /// Files by canonical href.
    #[serde(default)]
    pub items: BTreeMap<String, StateItem>,
}

/// One record file.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavItem"))]
#[serde(rename_all = "camelCase")]
pub struct StateItem {
    /// Empty when the server did not return one after an upload.
    pub etag: String,
    pub kind: Kind,
    /// Empty when the file could not be read as a record.
    pub id: String,
}

impl State {
    /// The href and item of a record.
    pub fn find(&self, kind: Kind, id: &str) -> Option<(&String, &StateItem)> {
        self.items
            .iter()
            .find(|(_, item)| item.kind == kind && item.id == id)
    }
}

/// A record, by kind and id.
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavKey"))]
#[serde(rename_all = "camelCase")]
pub struct Key {
    pub kind: Kind,
    pub id: String,
}

/// What to fetch and what disappeared, from the listing of one kind's folder.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavPull"))]
#[serde(rename_all = "camelCase")]
pub struct Pull {
    /// Hrefs to `GET`, canonical.
    pub fetch: Vec<String>,
    /// Hrefs gone from the server, canonical.
    pub removed: Vec<String>,
}

/// A file the caller fetched: its body, or none when the server no longer has it (`404`).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "WebdavFetched")
)]
#[serde(rename_all = "camelCase")]
pub struct Fetched {
    /// The kind of the folder the file is in.
    pub kind: Kind,
    pub href: String,
    /// The `ETag` response header.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// A record with an outbox entry: its change time now, or none when it was deleted (or left
/// the account) on the device.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "WebdavPending")
)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub kind: Kind,
    pub id: String,
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

/// The result of merging fetched files into the device.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavPulled"))]
#[serde(rename_all = "camelCase")]
pub struct Pulled {
    pub state: State,
    /// Records to store, created or replaced (without an outbox entry or undo).
    pub put: Vec<Record>,
    /// Records to delete from the device.
    pub deleted: Vec<Key>,
    /// Outbox entries to clear: the server's copy was newer and replaced the local change.
    pub dropped: Vec<Key>,
    /// Files that could not be read, with why; they are skipped until they change again.
    pub errors: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavMethod"))]
#[serde(rename_all = "UPPERCASE")]
pub enum Method {
    #[default]
    Put,
    Delete,
}

/// An HTTP request to make. Send `body` as `application/json`, with `If-Match` when `ifMatch`
/// is set and `If-None-Match: *` when `ifNoneMatch` is true.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "WebdavRequest")
)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub method: Method,
    /// Canonical href.
    pub href: String,
    pub kind: Kind,
    pub id: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_match: Option<String>,
    #[serde(default)]
    pub if_none_match: bool,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// A local change to upload: the record as it is now, or none when it is gone from the account.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "WebdavOutgoing")
)]
#[serde(rename_all = "camelCase")]
pub struct Outgoing {
    pub kind: Kind,
    pub id: String,
    #[cfg_attr(feature = "ts", ts(optional, type = "Record<string, unknown>"))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: i64,
}

/// The uploads for a set of local changes.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavPush"))]
#[serde(rename_all = "camelCase")]
pub struct Push {
    pub requests: Vec<Request>,
    /// Changes that need no request (a record deleted before it was ever uploaded): clear
    /// their outbox entries.
    pub unchanged: Vec<Key>,
}

/// How a `412 Precondition Failed` (or a `404` on an `If-Match` request) was settled.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "WebdavResolved")
)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    pub state: State,
    /// The request to send instead, when the local change won.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<Request>,
    /// The server's record to store, when it won; clear the outbox entry.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub put: Option<Record>,
    /// Why the server's file could not be read, when it could not.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Plans a pull from a `Depth: 1` `etags` listing of the folder of `kind` in the account at
/// `url`: files whose ETag is new or changed are fetched, stored ones not listed are removed.
/// Sub-folders and files that do not end in `.json` are left alone.
pub fn plan(state: &State, url: &str, kind: Kind, listing: &Multistatus) -> Pull {
    let base = folder(url, kind);
    let mut listed = BTreeSet::new();
    let mut fetch = Vec::new();
    for response in &listing.responses {
        let href = canonical(&response.href);
        let inside = href
            .strip_prefix(&base)
            .is_some_and(|name| !name.is_empty() && !name.contains('/') && name.ends_with(".json"));
        if response.collection || !inside || response.status.is_some_and(|code| code >= 300) {
            continue;
        }
        let known = state
            .items
            .get(&href)
            .filter(|item| item.kind == kind && !item.etag.is_empty());
        let etag = response.etag.as_deref().map(quoted);
        if known.is_none_or(|item| etag.as_ref() != Some(&item.etag)) {
            fetch.push(href.clone());
        }
        listed.insert(href);
    }
    let removed = state
        .items
        .iter()
        .filter(|(href, item)| item.kind == kind && !listed.contains(*href))
        .map(|(href, _)| href.clone())
        .collect();
    Pull { fetch, removed }
}

/// Merges fetched files (of every kind's `fetch`) and removed hrefs (every kind's `removed`)
/// into the device. `pending` holds the
/// records with outbox entries for this account.
///
/// A record changed on both sides keeps the copy with the later `updatedAt` (the server's on a
/// tie, as on the Taskies API); when the local copy wins, the stored ETag moves to the server's
/// copy, so the next `push` replaces it. A record deleted on the server and changed locally is
/// uploaded again; one changed on the server and deleted locally comes back.
pub fn merge(
    mut state: State,
    fetched: &[Fetched],
    removed: &[String],
    pending: &[Pending],
) -> Pulled {
    let mut pulled = Pulled::default();
    let mut seen = BTreeSet::new();
    let mut gone: Vec<String> = removed.iter().map(|href| canonical(href)).collect();
    for file in fetched {
        let kind = &file.kind;
        let href = canonical(&file.href);
        let Some(body) = &file.body else {
            gone.push(href);
            continue;
        };
        let etag = file.etag.as_deref().map(quoted).unwrap_or_default();
        let record = match decode(*kind, body) {
            Ok(record) => record,
            Err(error) => {
                pulled.errors.push(format!("{href}: {error}"));
                state.items.insert(
                    href,
                    StateItem {
                        etag,
                        kind: *kind,
                        id: String::new(),
                    },
                );
                continue;
            }
        };
        // A file whose ETag the device never got (the server or its CORS rules sent none) was
        // fetched without knowing whether it changed: a local deletion then still stands.
        let changed = state
            .items
            .get(&href)
            .is_none_or(|item| !item.etag.is_empty());
        // The same record under another href (renamed on the server): forget the old one.
        state
            .items
            .retain(|known, item| *known == href || item.kind != *kind || item.id != record.id);
        state.items.insert(
            href,
            StateItem {
                etag,
                kind: *kind,
                id: record.id.clone(),
            },
        );
        seen.insert((*kind, record.id.clone()));
        let key = Key {
            kind: *kind,
            id: record.id.clone(),
        };
        match find(pending, *kind, &record.id) {
            Some(local) if local.updated_at.is_some_and(|at| at > record.updated_at) => continue,
            Some(local) if local.updated_at.is_none() && !changed => continue,
            Some(_) => pulled.dropped.push(key),
            None => {}
        }
        pulled.put.push(record);
    }
    for href in gone {
        let Some(item) = state.items.remove(&href) else {
            continue;
        };
        if item.id.is_empty() || seen.contains(&(item.kind, item.id.clone())) {
            continue;
        }
        let key = Key {
            kind: item.kind,
            id: item.id,
        };
        match find(pending, key.kind, &key.id) {
            // Changed here, deleted there: the next push uploads it as new.
            Some(local) if local.updated_at.is_some() => {}
            Some(_) => pulled.dropped.push(key),
            None => pulled.deleted.push(key),
        }
    }
    pulled.state = state;
    pulled
}

/// An ETag as `If-Match` takes it: servers write `getetag` with or without quotes (WsgiDAV leaves
/// them out of listings but not out of headers), so a bare one gets them, and stored and listed
/// ETags compare.
fn quoted(etag: &str) -> String {
    let etag = etag.trim();
    if etag.is_empty() || etag.starts_with('"') || etag.starts_with("W/") {
        etag.to_owned()
    } else {
        format!("\"{etag}\"")
    }
}

fn find<'a>(pending: &'a [Pending], kind: Kind, id: &str) -> Option<&'a Pending> {
    pending
        .iter()
        .find(|local| local.kind == kind && local.id == id)
}

/// Plans uploads for local changes of the account at `url`: `PUT` with `If-Match` for known
/// files, `PUT` with `If-None-Match: *` for new ones ([`file`]), `DELETE` with `If-Match` for
/// deletions.
pub fn push(state: &State, url: &str, changes: &[Outgoing]) -> Push {
    let mut plan = Push::default();
    for change in changes {
        let known = state.find(change.kind, &change.id);
        let etag = known
            .map(|(_, item)| item.etag.clone())
            .filter(|etag| !etag.is_empty());
        let request = |method, href: String, if_none_match, body| Request {
            method,
            href,
            kind: change.kind,
            id: change.id.clone(),
            if_match: if if_none_match { None } else { etag.clone() },
            if_none_match,
            body,
        };
        let body = change
            .data
            .as_ref()
            .map(|data| encode(change.kind, data, change.updated_at));
        match (body, known) {
            (Some(body), Some((href, _))) => {
                plan.requests
                    .push(request(Method::Put, href.clone(), false, Some(body)));
            }
            (Some(body), None) => {
                let href = file(url, change.kind, &change.id);
                plan.requests
                    .push(request(Method::Put, href, true, Some(body)));
            }
            (None, Some((href, _))) => {
                plan.requests
                    .push(request(Method::Delete, href.clone(), false, None));
            }
            (None, None) => plan.unchanged.push(Key {
                kind: change.kind,
                id: change.id.clone(),
            }),
        }
    }
    plan
}

/// Records a successful request: the new `ETag` response header (none when the server sent
/// none, which makes the next sync fetch the file once), or the removal after a `DELETE`.
pub fn confirm(mut state: State, request: &Request, etag: Option<String>) -> State {
    let href = canonical(&request.href);
    match request.method {
        Method::Delete => {
            state.items.remove(&href);
        }
        Method::Put => {
            state.items.retain(|known, item| {
                *known == href || item.kind != request.kind || item.id != request.id
            });
            state.items.insert(
                href,
                StateItem {
                    etag: etag.as_deref().map(quoted).unwrap_or_default(),
                    kind: request.kind,
                    id: request.id.clone(),
                },
            );
        }
    }
    state
}

/// Settles a `412 Precondition Failed`: the caller fetched the file again (`current`, with its
/// ETag and body, or none when it is gone) and passes the local change. The later `updatedAt`
/// wins, the server's copy on a tie; a server copy that changed after a local deletion wins, so
/// nothing is lost.
pub fn resolve(
    mut state: State,
    request: &Request,
    current: Option<&Fetched>,
    local: &Outgoing,
) -> Resolved {
    let href = canonical(&request.href);
    let body = current.and_then(|current| current.body.as_deref());
    let (Some(current), Some(body)) = (current, body) else {
        // Gone from the server: upload a change again as new; a deletion is done.
        state.items.remove(&href);
        let retry = (request.method == Method::Put).then(|| Request {
            if_match: None,
            if_none_match: true,
            ..request.clone()
        });
        return Resolved {
            state,
            retry,
            ..Resolved::default()
        };
    };
    let etag = current.etag.as_deref().map(quoted).unwrap_or_default();
    let remote = match decode(request.kind, body) {
        Ok(remote) => remote,
        Err(error) => {
            // Unreadable on the server: keep it there and the local copy here.
            return Resolved {
                state,
                error: Some(format!("{href}: {error}")),
                ..Resolved::default()
            };
        }
    };
    state.items.insert(
        href.clone(),
        StateItem {
            etag: etag.clone(),
            kind: request.kind,
            id: remote.id.clone(),
        },
    );
    let local_wins = local.data.is_some() && local.updated_at > remote.updated_at;
    if local_wins && remote.id == request.id {
        let retry = Request {
            method: Method::Put,
            href,
            kind: request.kind,
            id: request.id.clone(),
            if_match: (!etag.is_empty()).then_some(etag),
            if_none_match: false,
            body: request.body.clone(),
        };
        return Resolved {
            state,
            retry: Some(retry),
            ..Resolved::default()
        };
    }
    Resolved {
        state,
        put: Some(remote),
        ..Resolved::default()
    }
}

#[cfg(test)]
mod tests;
