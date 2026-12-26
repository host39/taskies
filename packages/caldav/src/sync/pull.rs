use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use taskies_domain::{Label, Task};

use crate::dav::{DavResponse, Multistatus, canonical};
use crate::error::CaldavError;
use crate::mapping::{Mapping, read, write};
use crate::sync::state::{SyncItem, SyncState, alarms_only};

/// What to fetch and what disappeared, from a listing or a `sync-collection` report.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Pull {
    /// Hrefs to get with `calendar-multiget`, canonical.
    pub fetch: Vec<String>,
    /// Hrefs gone from the server, canonical.
    pub removed: Vec<String>,
    /// The token to store once the fetched resources are merged.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_token: Option<String>,
    /// The `getctag` to store once the fetched resources are merged.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctag: Option<String>,
    /// The server truncated the report (`507`): after merging, report again with the new
    /// token for the rest.
    #[serde(default)]
    pub more: bool,
}

/// The result of merging fetched resources into the device.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Pulled {
    /// The new state to store.
    pub state: SyncState,
    /// Tasks to store, created or replaced (without an outbox entry or undo).
    pub tasks: Vec<Task>,
    /// Ids of tasks to delete from the device.
    pub deleted: Vec<String>,
    /// Labels to create for new `CATEGORIES`.
    pub labels: Vec<Label>,
    /// Outbox entries (task ids) to clear: the server's copy was newer and replaced the
    /// local change.
    pub dropped: Vec<String>,
    /// Resources that could not be read; they are skipped until they change again.
    pub errors: Vec<ItemError>,
}

/// A resource that could not be read as a task.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ItemError {
    pub href: String,
    pub message: String,
}

/// Plans a pull from a `Depth: 1` `etags` listing of the calendar: resources whose ETag is
/// new or changed are fetched, stored ones not listed are removed. `ctag` is the calendar's
/// current `getctag`, stored after the merge.
pub fn plan_listing(state: &SyncState, listing: &Multistatus, ctag: Option<String>) -> Pull {
    let mut listed = BTreeSet::new();
    let mut fetch = Vec::new();
    for response in &listing.responses {
        let href = canonical(&response.href);
        if response.collection || is_collection(state, &href) {
            continue;
        }
        if response.status.is_some_and(|status| status == 404) {
            continue;
        }
        if is_new(state, &href, response) {
            fetch.push(href.clone());
        }
        listed.insert(href);
    }
    let removed = state
        .items
        .keys()
        .filter(|href| !listed.contains(*href))
        .cloned()
        .collect();
    Pull {
        fetch,
        removed,
        sync_token: None,
        ctag,
        more: false,
    }
}

/// Plans a pull from a `sync-collection` report: changed resources are fetched, ones with
/// status `404` are removed.
pub fn plan_sync(state: &SyncState, report: &Multistatus) -> Pull {
    let mut pull = Pull {
        sync_token: report.sync_token.clone(),
        ..Pull::default()
    };
    for response in &report.responses {
        let href = canonical(&response.href);
        if is_collection(state, &href) {
            pull.more |= response.status == Some(507);
            continue;
        }
        if response.status == Some(404) {
            if state.items.contains_key(&href) {
                pull.removed.push(href);
            }
        } else if !response.collection && is_new(state, &href, response) {
            pull.fetch.push(href);
        }
    }
    pull
}

/// Merges fetched resources (the `calendar-multiget` answer for `pull.fetch`) into the
/// device. `local` holds the device's tasks (at least those of this calendar's project) and
/// `pending` the task ids with outbox entries for this account.
/// An incomplete answer returns an error without a merge result or a new sync marker.
///
/// A task changed on both sides keeps the copy with the later `LAST-MODIFIED` / `updatedAt`,
/// except when only alarms changed on the server. Then the pending task edit survives.
/// When the local copy wins, its stored base moves to the server's copy, so the next `push`
/// uploads against the new ETag and keeps the server's other properties. A task deleted on
/// the server and changed locally is uploaded again; one changed on the server and deleted
/// locally comes back.
pub fn merge(
    state: SyncState,
    pull: &Pull,
    fetched: &[DavResponse],
    local: &[Task],
    pending: &[String],
    mapping: &Mapping,
) -> Result<Pulled, CaldavError> {
    let requested: BTreeSet<_> = pull.fetch.iter().map(|href| canonical(href)).collect();
    let mut answered = BTreeSet::new();
    let mut merging = Merging {
        mapping: mapping.clone(),
        pulled: Pulled {
            state,
            ..Pulled::default()
        },
        seen: BTreeSet::new(),
        local,
        pending,
    };
    let mut gone: Vec<String> = pull.removed.clone();
    for response in fetched {
        let href = canonical(&response.href);
        if !requested.contains(&href) {
            continue;
        }
        if response.collection || !answered.insert(href.clone()) {
            return Err(CaldavError::IncompleteMultiget);
        }
        match (response.status, response.data.as_deref()) {
            (Some(404), None) => gone.push(href),
            (None | Some(200..=299), Some(data)) => {
                merging.take(href, response, data)?;
            }
            _ => return Err(CaldavError::IncompleteMultiget),
        }
    }
    if answered != requested {
        return Err(CaldavError::IncompleteMultiget);
    }
    for href in gone {
        merging.remove(&href);
    }
    let mut pulled = merging.pulled;
    if pull.sync_token.is_some() {
        pulled.state.sync_token.clone_from(&pull.sync_token);
    }
    if pull.ctag.is_some() {
        pulled.state.ctag.clone_from(&pull.ctag);
    }
    Ok(pulled)
}

struct Merging<'a> {
    mapping: Mapping,
    pulled: Pulled,
    /// Task ids read in this merge.
    seen: BTreeSet<String>,
    local: &'a [Task],
    pending: &'a [String],
}

impl Merging<'_> {
    fn take(
        &mut self,
        href: String,
        response: &DavResponse,
        data: &str,
    ) -> Result<(), CaldavError> {
        let etag = response.etag.clone().unwrap_or_default();
        let remote = match read(data, &self.mapping, None) {
            Ok(remote) => remote,
            Err(error) => {
                self.pulled.errors.push(ItemError {
                    href: href.clone(),
                    message: error.to_string(),
                });
                self.store(href, etag, String::new(), data, None);
                return Ok(());
            }
        };
        let id = remote.task.id.clone();
        let local = self.local.iter().find(|task| task.id == id);
        let remote = match local {
            Some(local) => read(data, &self.mapping, Some(local)).unwrap_or(remote),
            None => remote,
        };
        let is_pending = self.pending.contains(&id);
        let mut local_wins =
            is_pending && local.is_some_and(|task| task.updated_at > remote.task.updated_at);
        if let Some(task) = local.filter(|_| is_pending)
            && alarms_only(self.pulled.state.items.get(&href), &id, data)
            && write(Some(data), task, &self.mapping)? != data
        {
            // Keep a wire edit queued only against an observed revision. A device-only
            // reminder edit needs no write and can accept the newer server copy as usual.
            if etag.trim().is_empty() {
                return Err(CaldavError::IncompleteMultiget);
            }
            local_wins = true;
        }
        // The same task under another href (moved on the server): forget the old one.
        self.pulled
            .state
            .items
            .retain(|known, item| *known == href || item.task_id != id);
        self.seen.insert(id.clone());
        self.store(href, etag, id.clone(), data, remote.rule.clone());
        if local_wins {
            return Ok(());
        }
        if is_pending {
            self.pulled.dropped.push(id);
        }
        for label in remote.labels {
            self.mapping.labels.push(label.clone());
            self.pulled.labels.push(label);
        }
        self.pulled.tasks.push(remote.task);
        Ok(())
    }

    fn remove(&mut self, href: &str) {
        let Some(item) = self.pulled.state.items.remove(href) else {
            return;
        };
        let id = item.task_id;
        if id.is_empty() || self.seen.contains(&id) {
            return;
        }
        let local = self.local.iter().any(|task| task.id == id);
        if self.pending.contains(&id) && local {
            // Changed here, deleted there: the next push uploads it as new.
            return;
        }
        if self.pending.contains(&id) {
            self.pulled.dropped.push(id.clone());
        }
        if local {
            self.pulled.deleted.push(id);
        }
    }

    fn store(
        &mut self,
        href: String,
        etag: String,
        task_id: String,
        ics: &str,
        rule: Option<String>,
    ) {
        self.pulled.state.items.insert(
            href,
            SyncItem {
                etag,
                task_id,
                ics: ics.to_owned(),
                rule,
            },
        );
    }
}

fn is_collection(state: &SyncState, href: &str) -> bool {
    href.trim_end_matches('/') == state.href.trim_end_matches('/')
}

fn is_new(state: &SyncState, href: &str, response: &DavResponse) -> bool {
    match (state.items.get(href), &response.etag) {
        (Some(item), Some(etag)) => item.etag.is_empty() || &item.etag != etag,
        _ => true,
    }
}
