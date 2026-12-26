use serde::{Deserialize, Serialize};
use taskies_domain::{Label, Task};

use crate::dav::{DavResponse, canonical, resource};
use crate::error::CaldavError;
use crate::mapping::{Mapping, read, write};
use crate::sync::state::{SyncItem, SyncState, alarms_only};

/// A local change to upload: the task as it is now, or none when it was deleted.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Outgoing {
    pub task_id: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<Task>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "UPPERCASE")]
pub enum Method {
    #[default]
    Put,
    Delete,
}

/// An HTTP request to make. Send `body` as `text/calendar; charset=utf-8`, with `If-Match`
/// when `ifMatch` is set and `If-None-Match: *` when `ifNoneMatch` is true.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DavRequest {
    pub method: Method,
    /// Canonical href; resolve it against the account URL with `join`.
    pub href: String,
    pub task_id: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_match: Option<String>,
    #[serde(default)]
    pub if_none_match: bool,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// The uploads for a set of local changes.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Push {
    pub requests: Vec<DavRequest>,
    /// Task ids whose change needs no request (only device-side fields changed, or a task
    /// deleted before it was ever uploaded): clear their outbox entries.
    pub unchanged: Vec<String>,
}

/// How a `412 Precondition Failed` (or a `404` on an `If-Match` upload) was settled.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    pub state: SyncState,
    /// The request to send instead, when the local change won.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<DavRequest>,
    /// The server's task to store, when it won; clear the outbox entry.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<Task>,
    /// Labels to create for the server's task.
    #[serde(default)]
    pub labels: Vec<Label>,
}

/// Plans uploads for local changes of this calendar's tasks: `PUT` with `If-Match` for known
/// resources, `PUT` with `If-None-Match: *` for new ones (at `<calendar>/<task id>.ics`),
/// `DELETE` with `If-Match` for deletions. Each body is the task merged into the stored copy
/// (`write`), so other clients' properties stay.
pub fn push(state: &SyncState, changes: &[Outgoing], mapping: &Mapping) -> Push {
    let mut plan = Push::default();
    for change in changes {
        let known = state.find(&change.task_id);
        let etag = known
            .map(|(_, item)| item.etag.clone())
            .filter(|etag| !etag.is_empty());
        match (&change.task, known) {
            (Some(task), Some((href, item))) => {
                let body = write(Some(&item.ics), task, mapping)
                    .or_else(|_| write(None, task, mapping))
                    .unwrap_or_default();
                if body == item.ics {
                    plan.unchanged.push(task.id.clone());
                    continue;
                }
                plan.requests.push(DavRequest {
                    method: Method::Put,
                    href: href.clone(),
                    task_id: task.id.clone(),
                    if_match: etag,
                    if_none_match: false,
                    body: Some(body),
                });
            }
            (Some(task), None) => plan.requests.push(DavRequest {
                method: Method::Put,
                href: resource(&state.href, &task.id),
                task_id: task.id.clone(),
                if_match: None,
                if_none_match: true,
                body: write(None, task, mapping).ok(),
            }),
            (None, Some((href, _))) => plan.requests.push(DavRequest {
                method: Method::Delete,
                href: href.clone(),
                task_id: change.task_id.clone(),
                if_match: etag,
                if_none_match: false,
                body: None,
            }),
            (None, None) => plan.unchanged.push(change.task_id.clone()),
        }
    }
    plan
}

/// Records a successful upload: the new `ETag` response header (none when the server sent
/// none, which makes the next sync fetch the resource once), or the removal after a `DELETE`.
pub fn confirm(mut state: SyncState, request: &DavRequest, etag: Option<String>) -> SyncState {
    let href = canonical(&request.href);
    match request.method {
        Method::Delete => {
            state.items.remove(&href);
        }
        Method::Put => {
            let rule = state.items.get(&href).and_then(|item| item.rule.clone());
            state
                .items
                .retain(|known, item| *known == href || item.task_id != request.task_id);
            state.items.insert(
                href,
                SyncItem {
                    etag: etag.unwrap_or_default(),
                    task_id: request.task_id.clone(),
                    ics: request.body.clone().unwrap_or_default(),
                    rule,
                },
            );
        }
    }
    state
}

/// Settles a `412 Precondition Failed`: the caller fetched the resource again (`current`,
/// with its status, ETag and data, or none if absence was confirmed) and passes the local
/// task (none for a deletion). A failed or unreadable fetch cannot settle the local change.
/// The later `LAST-MODIFIED` / `updatedAt` wins, as on the Taskies API; a server copy that
/// changed after a local deletion wins.
pub fn resolve(
    mut state: SyncState,
    request: &DavRequest,
    current: Option<&DavResponse>,
    local: Option<&Task>,
    mapping: &Mapping,
) -> Result<Resolved, CaldavError> {
    let href = canonical(&request.href);
    let Some(current) = current.filter(|response| response.status != Some(404)) else {
        // Gone from the server: upload a change again as new; a deletion is done.
        state.items.remove(&href);
        let retry = (request.method == Method::Put && local.is_some()).then(|| DavRequest {
            if_match: None,
            if_none_match: true,
            ..request.clone()
        });
        return Ok(Resolved {
            state,
            retry,
            ..Resolved::default()
        });
    };
    if let Some(status) = current.status.filter(|status| !(200..300).contains(status)) {
        return Err(CaldavError::xml(format!(
            "could not read the task after a conflict (HTTP {status})"
        )));
    }
    let data = current
        .data
        .as_deref()
        .ok_or_else(|| CaldavError::xml("the conflict response did not contain calendar data"))?;
    let etag = current
        .etag
        .as_ref()
        .filter(|etag| !etag.trim().is_empty())
        .ok_or_else(|| CaldavError::xml("the conflict response did not contain an ETag"))?;
    let remote = read(data, mapping, local)?;
    let winner = local.filter(|local| {
        local.updated_at > remote.task.updated_at
            || (request.method == Method::Put
                && request.task_id == local.id
                && local.id == remote.task.id
                && alarms_only(state.items.get(&href), &local.id, data))
    });
    state.items.insert(
        href.clone(),
        SyncItem {
            etag: etag.clone(),
            task_id: remote.task.id.clone(),
            ics: data.to_owned(),
            rule: remote.rule.clone(),
        },
    );
    if let Some(local) = winner {
        let body = write(Some(data), local, mapping)?;
        let retry = (body != data).then(|| DavRequest {
            method: Method::Put,
            href,
            task_id: local.id.clone(),
            if_match: Some(etag.clone()),
            if_none_match: false,
            body: Some(body),
        });
        return Ok(Resolved {
            state,
            retry,
            ..Resolved::default()
        });
    }
    Ok(Resolved {
        state,
        retry: None,
        task: Some(remote.task),
        labels: remote.labels,
    })
}
