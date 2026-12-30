//! The keys of encrypted lists that are shared (`docs/e2ee.md`, "Shared Lists"): opens the
//! account's sharing key and the groups of the lists it reads. It accepts no keys, invites nobody
//! and changes no group: a person does that in an app, where they can compare codes.

use std::fmt;

use std::collections::{BTreeMap, BTreeSet};

use http::Method;
use rsauth::vault::{
    Access, Caller, GroupPage, GroupState, HeldGroup, Identity, KeyRing, Keys, Sharing, Trust,
    VaultError,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};

/// The highest revision of the account's sharing key a device opened, and the data key it was sealed
/// under. An earlier one could hide people whose key changed.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Seen {
    pub kid: String,
    pub revision: i64,
}

struct Open {
    account: String,
    identity: Identity,
    trust: Trust,
    revision: i64,
    ring: KeyRing,
}

/// The open groups, and which list each one encrypts.
#[derive(Default)]
pub struct Lists {
    open: Option<Open>,
    /// The account's own lists, by what their project records say under the account's key.
    own: BTreeMap<String, String>,
    /// Every list of the account's own. The server cannot give one to somebody else, which would
    /// encrypt it for their group.
    mine: BTreeSet<String>,
    /// Lists of others, by what the server said when each one came.
    joined: BTreeMap<String, String>,
}

impl fmt::Debug for Lists {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Lists")
            .field("open", &self.open.is_some())
            .field("owned", &self.own.len())
            .field("joined", &self.joined.len())
            .finish_non_exhaustive()
    }
}

impl Lists {
    /// The group's key with that id, `None` while it is not open here.
    pub fn key(&self, group: &str, kid: &str) -> Option<Keys> {
        self.open.as_ref()?.ring.group(group)?.key(kid).ok()
    }

    pub(crate) fn admit(&self, group: &str, kid: &str) -> Result<Keys, VaultError> {
        self.open
            .as_ref()
            .ok_or(VaultError::OtherKey)?
            .ring
            .admit(group, kid)
    }

    pub(crate) fn before_records(&self) -> BTreeMap<String, String> {
        self.open
            .as_ref()
            .map(|open| {
                // Pending invitations have no complete record history yet.
                let mut before = open.ring.before_records();
                before.retain(|id, _| open.ring.group(id).is_some_and(HeldGroup::accepted));
                before
            })
            .unwrap_or_default()
    }

    pub(crate) fn after_records(
        &mut self,
        before: &BTreeMap<String, String>,
        wanted: &BTreeSet<String>,
    ) {
        if let Some(open) = &mut self.open {
            let read = before
                .keys()
                .filter(|id| !wanted.contains(*id))
                .cloned()
                .collect::<Vec<_>>();
            open.ring.after_records(before, &read);
        }
    }

    /// The group that encrypts a list.
    pub fn group(&self, list: &str) -> Option<&str> {
        let theirs = || self.joined.get(list).filter(|_| !self.mine.contains(list));
        self.own.get(list).or_else(theirs).map(String::as_str)
    }

    /// The group that encrypts a list, and its current key.
    pub fn seals(&self, account: &Keys, list: &str) -> Option<(&str, Option<&Keys>)> {
        let group = self.group(list)?;
        Some((
            group,
            self.open
                .as_ref()
                .and_then(|open| open.ring.writing(account, &open.trust, group)),
        ))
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

    /// Drop open group material between hosted tool calls. Keep the list ownership and
    /// group bindings checked during the grant's previous calls.
    pub(crate) fn release_keys(&mut self) {
        self.open = None;
    }

    /// Keep the last complete round and its marks across interrupted requests.
    pub(crate) async fn read(
        &mut self,
        server: &impl Api,
        token: &str,
        keys: &Keys,
        access: Access,
        seen: &mut Option<Seen>,
    ) -> BridgeResult<()> {
        let open = match &mut self.open {
            Some(open) => open,
            none => {
                let me: Value = get(server, token, "api/auth/me").await?;
                let account = me["id"].as_str().ok_or(BridgeError::Tampered)?.to_owned();
                let (identity, trust, revision) =
                    sharing(server, token, &account, keys, access, seen).await?;
                none.insert(Open {
                    account,
                    identity,
                    trust,
                    revision,
                    ring: KeyRing::new(),
                })
            }
        };
        let mut round = open.ring.begin(access, &open.trust);
        loop {
            let path = format!("api/auth/sharing/groups?{}", round.query());
            let page: GroupPage = get(server, token, &path).await?;
            if !round.add(keys, page).map_err(sharing_error)? {
                break;
            }
        }
        if open.revision != round.revision() {
            (open.identity, open.trust, open.revision) =
                sharing(server, token, &open.account, keys, access, seen).await?;
        }
        let caller = Caller {
            identity: &open.identity,
            keys,
            access,
        };
        let mut answers = Vec::new();
        for (id, from) in open
            .ring
            .apply(caller, &mut open.trust, round)
            .map_err(sharing_error)?
        {
            let path = format!("api/auth/sharing/groups/{id}?from={from}");
            let state = match get::<GroupState>(server, token, &path).await {
                Err(BridgeError::Server { status: 404, .. }) => None,
                result => Some(result?),
            };
            answers.push((id, state));
        }
        for (group, error) in open
            .ring
            .retry(caller, &mut open.trust, answers)
            .map_err(sharing_error)?
        {
            tracing::warn!(group, %error, "client.lists.group.refused");
        }
        Ok(())
    }
}

fn sharing_error(error: VaultError) -> BridgeError {
    match error {
        VaultError::OtherKey => BridgeError::Refused(
            "the account's key was replaced a moment ago, run the tool again".into(),
        ),
        VaultError::Restored | VaultError::Rollback => BridgeError::Restored,
        other => other.into(),
    }
}

/// Only the current account key can authenticate the sharing identity.
async fn sharing(
    server: &impl Api,
    token: &str,
    account: &str,
    keys: &Keys,
    access: Access,
    seen: &mut Option<Seen>,
) -> BridgeResult<(Identity, Trust, i64)> {
    let sharing: Sharing = get(server, token, "api/auth/sharing").await?;
    let kid = keys.kid().to_string();
    let lowest = seen
        .as_ref()
        .filter(|seen| seen.kid == kid)
        .map_or(0, |seen| seen.revision);
    let (identity, trust) = sharing
        .open(keys, account, lowest, access)
        .map_err(sharing_error)?;
    let revision = sharing.revision;
    *seen = Some(Seen { kid, revision });
    Ok((identity, trust, revision))
}

async fn get<T: DeserializeOwned>(server: &impl Api, token: &str, path: &str) -> BridgeResult<T> {
    let answer = server.send(Method::GET, path, Some(token), None).await?;
    if !answer.ok() {
        return Err(answer.error());
    }
    serde_json::from_value(answer.body["data"].clone()).map_err(|_| BridgeError::Tampered)
}

#[cfg(test)]
#[path = "../tests/support/lists.rs"]
mod tests;
