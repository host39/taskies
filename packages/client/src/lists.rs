//! The keys of encrypted lists that are shared (`docs/e2ee.md`, "Shared Lists"): opens the
//! account's sharing key and the groups of the lists it reads. It accepts no keys, invites nobody
//! and changes no group: a person does that in an app, where they can compare codes.

use std::collections::{BTreeMap, BTreeSet};

use http::Method;
use rsauth::vault::{Group, GroupState, Identity, Keys, Sharing, Trust};
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::records::Cache;

/// The open groups, and which list each one encrypts.
#[derive(Default)]
pub struct Lists {
    groups: BTreeMap<String, Group>,
    /// The account's own lists, by what their project records say under the account's key.
    own: BTreeMap<String, String>,
    /// Every list of the account's own. The server cannot give one to somebody else, which would
    /// encrypt it for their group.
    mine: BTreeSet<String>,
    /// Lists of others, by what the server said when each one came.
    joined: BTreeMap<String, String>,
}

impl Lists {
    /// The group's key with that id, `None` while it is not open here.
    pub fn key(&self, group: &str, kid: &str) -> Option<Keys> {
        self.groups.get(group)?.key(kid).ok()
    }

    /// The group that encrypts a list.
    pub fn group(&self, list: &str) -> Option<&str> {
        let theirs = || self.joined.get(list).filter(|_| !self.mine.contains(list));
        self.own.get(list).or_else(theirs).map(String::as_str)
    }

    /// The group that encrypts a list, and its current key.
    pub fn seals(&self, list: &str) -> Option<(&str, Option<&Keys>)> {
        let group = self.group(list)?;
        Some((group, self.groups.get(group).map(Group::keys)))
    }

    /// Whether somebody else owns the list.
    pub fn joined(&self, list: &str) -> bool {
        !self.mine.contains(list) && self.joined.contains_key(list)
    }

    /// Notes a list with a record that only the account itself can have written.
    pub fn claim(&mut self, list: &str) {
        self.mine.insert(list.to_owned());
    }

    /// Takes the group of a list of the account's own from its project record.
    pub fn set_own(&mut self, list: &str, group: Option<&str>) {
        self.claim(list);
        match group {
            Some(group) => self.own.insert(list.to_owned(), group.to_owned()),
            None => self.own.remove(list),
        };
    }

    /// Takes the lists of others from a sync answer's `shares`. One that is `here` keeps its group:
    /// with another one, the server could have what is written to it encrypted for other people.
    pub fn set_joined(&mut self, shares: &[Value], here: impl Fn(&str) -> bool) {
        self.joined.retain(|list, _| here(list));
        let named: Vec<_> = shares
            .iter()
            .filter(|share| share["role"] != "owner")
            .filter_map(|share| {
                let list = share["id"].as_str()?.to_owned();
                Some((list, share["group"].as_str()?.to_owned()))
            })
            .collect();
        for (list, group) in named {
            self.joined.entry(list).or_insert(group);
        }
    }

    pub fn hold(&mut self, group: Group) {
        self.groups.insert(group.header().group.clone(), group);
    }
}

/// Opens `groups` again with what the server has now, and then the records that waited for them.
/// A group that does not open leaves its records out.
pub async fn open(
    server: &impl Api,
    token: &str,
    cache: &mut Cache,
    groups: BTreeSet<String>,
) -> BridgeResult<()> {
    let Some(keys) = cache.keys().filter(|_| !groups.is_empty()) else {
        return Ok(());
    };
    let Some((identity, trust)) = identity(server, token, keys).await? else {
        return Ok(());
    };
    for id in groups {
        let from = trust.epoch(&id).unwrap_or_default();
        let path = format!("api/auth/sharing/groups/{id}?from={from}");
        let Some(state) = get::<GroupState>(server, token, &path).await? else {
            continue;
        };
        // What this learns about the group stays here: an app stores it.
        match identity.open_group(&mut trust.clone(), &id, &state) {
            Ok(group) => cache.hold(group),
            Err(error) => tracing::warn!(%error, "client.lists.group.refused"),
        }
    }
    Ok(())
}

/// The account's sharing key and what its apps accepted, `None` when it does not open here.
async fn identity(
    server: &impl Api,
    token: &str,
    keys: &[Keys],
) -> BridgeResult<Option<(Identity, Trust)>> {
    let Some(me) = get::<Value>(server, token, "api/auth/me").await? else {
        return Ok(None);
    };
    let Some(sharing) = get::<Sharing>(server, token, "api/auth/sharing").await? else {
        return Ok(None);
    };
    let account = me["id"].as_str().unwrap_or_default();
    let opened = keys
        .iter()
        .find_map(|keys| sharing.open(keys, account, 0).ok());
    if opened.is_none() {
        tracing::warn!("client.lists.identity.refused");
    }
    Ok(opened)
}

/// The `data` of an answer; `None` when the server refuses or answers something else.
async fn get<T: DeserializeOwned + Send>(
    server: &impl Api,
    token: &str,
    path: &str,
) -> BridgeResult<Option<T>> {
    let answer = server.send(Method::GET, path, Some(token), None).await?;
    if !answer.ok() {
        return match answer.error() {
            BridgeError::Expired => Err(BridgeError::Expired),
            _ => Ok(None),
        };
    }
    Ok(serde_json::from_value(answer.body["data"].clone()).ok())
}
