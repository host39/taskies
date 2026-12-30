//! Open list keys and create private groups for new projects. Invitations, key acceptance
//! and membership changes stay in the apps, where a person can compare codes.

use std::fmt;

use std::collections::{BTreeMap, BTreeSet};

use http::Method;
use rsauth::vault::{
    Access, Caller, Changed, GroupPage, GroupState, HeldGroup, Identity, KeyRing, Keys, Operation,
    People, Planned, Sharing, Trust, VaultError,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use taskies_crypto::list_group;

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

/// Keep the owner identity pinned while a list is present. A later sync response may
/// revoke edit access, but cannot redirect a write to another owner's list.
struct Membership {
    owner: String,
    active: bool,
    edit: bool,
}

#[derive(Default)]
pub struct Lists {
    open: Option<Open>,
    mine: BTreeSet<String>,
    joined: BTreeMap<String, Membership>,
}

impl fmt::Debug for Lists {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Lists")
            .field("open", &self.open.is_some())
            .field("owned", &self.mine.len())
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

    /// A private group is authenticated under the account key. Shared groups must
    /// identify the expected owner as a manager in the verified header.
    pub fn group(&self, list: &str) -> Option<String> {
        let open = self.open.as_ref()?;
        let owner = if self.joined(list) {
            let membership = self.joined.get(list)?;
            if !membership.active || membership.owner == open.account {
                return None;
            }
            &membership.owner
        } else {
            &open.account
        };
        Self::verified_group(open, owner, list)
    }

    /// Check an authenticated project proof independently of the server's share hints.
    pub(crate) fn own_group(&self, list: &str) -> Option<String> {
        let open = self.open.as_ref()?;
        Self::verified_group(open, &open.account, list)
    }

    fn verified_group(open: &Open, owner: &str, list: &str) -> Option<String> {
        let id = list_group(owner, list);
        let held = open.ring.group(&id)?;
        if !held.accepted() || held.parent().is_some() {
            return None;
        }
        let verified = match held.header() {
            None => owner == open.account,
            Some(header) => header
                .member(owner)
                .is_some_and(|member| member.manager && !member.inherited),
        };
        verified.then_some(id)
    }

    pub fn seals(&self, account: &Keys, list: &str) -> Option<(String, &Keys)> {
        let open = self.open.as_ref()?;
        if self.joined(list) && !self.joined.get(list)?.edit {
            return None;
        }
        let group = self.group(list)?;
        let keys = open.ring.writing(account, &open.trust, &group)?;
        Some((group, keys))
    }

    pub fn joined(&self, list: &str) -> bool {
        !self.mine.contains(list) && self.joined.contains_key(list)
    }

    pub(crate) fn joined_owner(&self, list: &str) -> Option<&str> {
        let membership = self.joined.get(list)?;
        (membership.active && !self.mine.contains(list)).then_some(membership.owner.as_str())
    }

    /// Check the current membership and accepted group once per list, even for large pulls.
    pub(crate) fn readable(&self) -> BTreeMap<&str, &str> {
        self.joined
            .keys()
            .filter_map(|list| {
                let owner = self.joined_owner(list)?;
                self.group(list)?;
                Some((list.as_str(), owner))
            })
            .collect()
    }

    pub(crate) fn claim(&mut self, list: &str) {
        self.mine.insert(list.to_owned());
    }

    pub fn set_joined(&mut self, shares: &[Value], here: impl Fn(&str) -> bool) {
        self.joined.retain(|list, membership| {
            membership.active = false;
            here(list)
        });
        for share in shares {
            let (Some(list), Some(owner), Some(role @ ("editor" | "viewer"))) = (
                share["id"].as_str(),
                share["owner"].as_str(),
                share["role"].as_str(),
            ) else {
                continue;
            };
            let membership = self
                .joined
                .entry(list.to_owned())
                .or_insert_with(|| Membership {
                    owner: owner.to_owned(),
                    active: false,
                    edit: false,
                });
            membership.active = membership.owner == owner;
            membership.edit = role == "editor";
        }
    }

    /// Plan only missing, locally created projects. A competing device may have
    /// committed the same group, in which case the caller must read its key.
    pub(crate) async fn create(
        &mut self,
        server: &impl Api,
        token: &str,
        keys: &Keys,
        access: Access,
        lists: &BTreeSet<String>,
        seen: &mut Option<Seen>,
    ) -> BridgeResult<()> {
        for attempt in 0..2 {
            let open = self.open.as_mut().ok_or(BridgeError::Tampered)?;
            let (new_lists, operations): (Vec<_>, Vec<_>) = lists
                .iter()
                .filter_map(|list| {
                    let group = list_group(&open.account, list);
                    open.ring.group(&group).is_none().then_some((
                        list,
                        Operation::Create {
                            group,
                            parent: None,
                        },
                    ))
                })
                .unzip();
            if operations.is_empty() {
                break;
            }
            let caller = Caller {
                identity: &open.identity,
                keys,
                access,
            };
            let Planned::Ready(plan) = open
                .ring
                .plan(
                    &mut |bytes: &mut [u8]| server.fill(bytes),
                    caller,
                    (&open.trust, open.revision),
                    &operations,
                    &People::new(),
                )
                .map_err(sharing_error)?
            else {
                return Err(BridgeError::Tampered);
            };
            let answer = server
                .send(
                    Method::POST,
                    "api/v1/lists/keys",
                    Some(token),
                    Some(&json!({"keys": plan.request(), "lists": new_lists})),
                )
                .await?;
            if attempt == 0 && answer.status == 409 && answer.code() == Some("SHARING_CONFLICT") {
                self.read(server, token, keys, access, seen).await?;
                continue;
            }
            if !answer.ok() {
                return Err(answer.error());
            }
            let changed: Changed = serde_json::from_value(answer.body["data"].clone())
                .map_err(|_| BridgeError::Tampered)?;
            if let Some(revision) = changed.revision {
                if revision <= open.revision {
                    return Err(BridgeError::Restored);
                }
                open.revision = revision;
                *seen = Some(Seen {
                    kid: keys.kid().to_string(),
                    revision,
                });
            }
            open.ring.done(&mut open.trust, *plan, &changed);
            break;
        }
        self.mine.extend(lists.iter().cloned());
        Ok(())
    }

    /// Drop open group material between hosted tool calls. Keep the list ownership and
    /// member identities checked during the grant's previous calls.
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
            let state = read_group(server, token, &id, from).await?;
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

async fn read_group(
    server: &impl Api,
    token: &str,
    id: &str,
    from: i64,
) -> BridgeResult<Option<GroupState>> {
    let path = format!("api/auth/sharing/groups/{id}?from={from}");
    let Some(mut group) = group_page(server, token, &path).await? else {
        return Ok(None);
    };
    if group.id != id {
        return Err(BridgeError::Tampered);
    }
    let mut position = (from, 0);
    while let Some(rest) = group.rest {
        if rest.from < position.0 || rest.past < position.1 || (rest.from, rest.past) == position {
            return Err(BridgeError::Tampered);
        }
        position = (rest.from, rest.past);
        let path = format!(
            "api/auth/sharing/groups/{id}?from={}&past={}",
            rest.from, rest.past
        );
        let Some(next) = group_page(server, token, &path).await? else {
            return Ok(None);
        };
        if next.id != id {
            return Err(BridgeError::Tampered);
        }
        group.extend(next);
    }
    Ok(Some(group))
}

async fn group_page(
    server: &impl Api,
    token: &str,
    path: &str,
) -> BridgeResult<Option<GroupState>> {
    match get::<GroupState>(server, token, path).await {
        Err(BridgeError::Server { status: 404, .. }) => Ok(None),
        result => result.map(Some),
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
