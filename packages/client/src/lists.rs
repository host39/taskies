//! The keys of encrypted lists that are shared (`docs/e2ee.md`, "Shared Lists"): opens the
//! account's sharing key and the groups of the lists it reads. It accepts no keys, invites nobody
//! and changes no group: a person does that in an app, where they can compare codes.

use std::fmt;

use std::collections::{BTreeMap, BTreeSet};

use http::Method;
use rsauth::vault::{Access, Group, GroupState, Identity, Keys, Sharing, Trust};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::records::Cache;

/// The highest revision of the account's sharing key a device opened, and the data key it was sealed
/// under. An earlier one could hide people whose key changed.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Seen {
    pub kid: String,
    pub revision: i64,
}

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

impl fmt::Debug for Lists {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Lists")
            .field("groups", &self.groups.len())
            .field("owned", &self.own.len())
            .field("joined", &self.joined.len())
            .finish_non_exhaustive()
    }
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

    /// Drop open group material between hosted tool calls. Keep the list ownership and
    /// group bindings checked during the grant's previous calls.
    pub(crate) fn release_groups(&mut self) {
        self.groups.clear();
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
    // Whoever holds a key that was replaced could have sealed a sharing key of their own under it.
    let keys = cache.key();
    if groups.is_empty() {
        return Ok(());
    }
    let access = cache.access();
    let opened = identity(server, token, keys, cache.sharing.as_ref(), access).await?;
    let Some((identity, trust, seen)) = opened else {
        return Ok(());
    };
    cache.sharing = Some(seen);
    for id in groups {
        let from = trust.epoch(&id, access).unwrap_or_default();
        let path = format!("api/auth/sharing/groups/{id}?from={from}");
        let Some(state) = get::<GroupState>(server, token, &path).await? else {
            continue;
        };
        // What this learns about the group stays here: an app stores it.
        match identity.open_group(&mut trust.clone(), &id, &state, access) {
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
    keys: &Keys,
    seen: Option<&Seen>,
    access: Access,
) -> BridgeResult<Option<(Identity, Trust, Seen)>> {
    let Some(me) = get::<Value>(server, token, "api/auth/me").await? else {
        return Ok(None);
    };
    let Some(sharing) = get::<Sharing>(server, token, "api/auth/sharing").await? else {
        return Ok(None);
    };
    let account = me["id"].as_str().unwrap_or_default();
    let kid = keys.kid().to_string();
    let lowest = seen.filter(|seen| seen.kid == kid);
    let lowest = lowest.map_or(0, |seen| seen.revision);
    match sharing.open(keys, account, lowest, access) {
        Ok((identity, trust)) => {
            let revision = sharing.revision;
            Ok(Some((identity, trust, Seen { kid, revision })))
        }
        Err(error) => {
            tracing::warn!(%error, "client.lists.identity.refused");
            Ok(None)
        }
    }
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

#[cfg(test)]
mod tests {
    use futures_util::FutureExt;
    use rsauth::vault::{Caller, DataKey, Kid, Person, Seat, SignedHeader};
    use serde_json::json;
    use taskies_crypto::{Part, Shared};

    use super::*;
    use crate::api::Answer;

    const ACCOUNT: &str = "01890a5d-ac96-774b-bcce-b302099a8057";

    const GROUP: &str = "01890a5d-ac96-774b-bcce-b302099a8058";

    /// Answers with the sharing state and the group it holds, for [`ACCOUNT`].
    struct Stored(Value, Value);

    impl Api for Stored {
        async fn send_as(
            &self,
            _: Method,
            path: &str,
            _: Option<&str>,
            _: Option<&Value>,
            _: &str,
        ) -> BridgeResult<Answer> {
            let data = match path {
                "api/auth/me" => json!({ "id": ACCOUNT }),
                "api/auth/sharing" => self.0.clone(),
                _ => self.1.clone(),
            };
            let body = json!({ "data": data });
            Ok(Answer { status: 200, body })
        }

        fn agent(&self) -> &str {
            "test"
        }

        fn origin(&self) -> &str {
            "https://tasks.example.com"
        }

        fn now(&self) -> i64 {
            0
        }

        fn fill(&self, bytes: &mut [u8]) {
            bytes.fill(1);
        }
    }

    fn keys(byte: u8) -> Keys {
        Keys::new(DataKey::new([byte; 32]), Kid::new([byte; 16]))
    }

    /// Bytes that differ from call to call.
    fn counting() -> impl FnMut(&mut [u8]) + Send {
        let mut next = 0;
        move |bytes: &mut [u8]| {
            next += 1;
            bytes.fill(next);
        }
    }

    fn saved(identity: &Identity, keys: &Keys, trust: &Trust, revision: i64) -> Value {
        let saved = identity.save(&mut counting(), keys, trust, revision - 1);
        let mut state = serde_json::to_value(saved.expect("saved")).expect("json");
        state["revision"] = json!(revision);
        state
    }

    /// What the server has after a device saved the account's sharing key under `keys`.
    fn stored(keys: &Keys, revision: i64) -> Stored {
        let identity = Identity::generate(&mut counting(), ACCOUNT).expect("identity");
        Stored(
            saved(&identity, keys, &Trust::default(), revision),
            Value::Null,
        )
    }

    /// The group [`GROUP`] as `identity` makes it, with nobody else in it, and a task it encrypts.
    fn group(identity: &Identity, trust: &mut Trust) -> (Value, Value) {
        let seat = Seat {
            account: ACCOUNT.into(),
            key: identity.public(),
            manager: true,
        };
        let (group, change) = Group::create(
            &mut counting(),
            Caller {
                identity,
                keys: &keys(1),
                access: Access::Server,
            },
            trust,
            GROUP,
            &[seat],
        )
        .expect("group");
        let state = GroupState {
            id: GROUP.into(),
            own: None,
            headers: vec![SignedHeader {
                header: change.header,
                signature: change.signature,
            }],
            grant: change.grants.into_iter().next().map(|grant| grant.sealed),
            slot: None,
            past: Vec::new(),
            accepted: true,
            members: vec![Person {
                account: ACCOUNT.into(),
                accepted: true,
                open: false,
                signing: identity.public().signing,
            }],
        };
        let task = json!({ "id": "task", "projectId": "list", "title": "Milk", "createdAt": 1, "updatedAt": 1 });
        let shared = taskies_crypto::seal_part(
            group.keys(),
            &mut counting(),
            Part::Shared,
            "tasks",
            "task",
            &task,
        );
        let data = Shared {
            list: "list".into(),
            group: GROUP.into(),
            shared: shared.expect("sealed"),
            own: None,
        };
        (
            serde_json::to_value(state).expect("group state"),
            serde_json::to_value(data).expect("json"),
        )
    }

    /// Whether a cache with the account's second key reads `task` on `server`, in a list that
    /// somebody shares with the account.
    fn reads(server: &Stored, task: &Value) -> bool {
        let mut cache = Cache::sealed(keys(2), vec![keys(1)], Access::OnlyMyDevices);
        let row = json!({ "kind": "tasks", "id": "task", "data": task, "seq": 1 });
        let shares = [json!({ "id": "list", "role": "editor", "group": GROUP })];
        cache
            .pull(&json!({ "cursor": 1, "pull": [row], "shares": shares }))
            .expect("pull");
        let wanted = cache.wanted();
        assert_eq!(wanted, BTreeSet::from([GROUP.to_owned()]));
        let opened = open(server, "token", &mut cache, wanted).now_or_never();
        opened.expect("ready").expect("answers");
        !cache.records().is_empty()
    }

    fn opens(server: &Stored, keys: &Keys, seen: Option<&Seen>) -> Option<Seen> {
        let opened = identity(server, "token", keys, seen, Access::OnlyMyDevices).now_or_never();
        let opened = opened.expect("ready").expect("answers");
        opened.map(|(_, _, seen)| seen)
    }

    #[test]
    fn a_replaced_account_key_brings_no_sharing_key() {
        assert!(opens(&stored(&keys(1), 3), &keys(1), None).is_some());
        assert!(opens(&stored(&keys(1), 3), &keys(2), None).is_none());
    }

    #[test]
    fn an_earlier_sharing_key_makes_no_groups() {
        let mut random = counting();
        let stolen = Identity::generate(&mut random, ACCOUNT).expect("identity");
        let mut trust = Trust::default();
        let (state, task) = group(&stolen, &mut trust);

        // The account knew the group before it replaced its sharing key, so it still opens.
        let mut known = trust.clone();
        let next = known.replace(&mut random, &stolen).expect("replaced");
        let server = Stored(saved(&next, &keys(2), &known, 2), state.clone());
        assert!(reads(&server, &task));

        let mut unknown = Trust::default();
        let next = unknown.replace(&mut random, &stolen).expect("replaced");
        let server = Stored(saved(&next, &keys(2), &unknown, 2), state);
        assert!(!reads(&server, &task));
    }

    #[test]
    fn an_earlier_sharing_key_does_not_come_back() {
        let seen = opens(&stored(&keys(1), 3), &keys(1), None);
        assert!(opens(&stored(&keys(1), 2), &keys(1), seen.as_ref()).is_none());
        // A replaced account key starts again: the server keeps the revision of its own.
        assert!(opens(&stored(&keys(2), 1), &keys(2), seen.as_ref()).is_some());
    }
}
