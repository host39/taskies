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
                .and_then(|open| open.ring.writing(account, group)),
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
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use rsauth::vault::{Memory, Operation, ServerKey, Standing, standing};
    use serde_json::json;
    use std::sync::atomic::Ordering;
    use taskies_crypto::{Part, Shared};
    use taskies_tools::rpc::{Call, Outcome};

    use crate::records::Cache;
    use crate::support::{Group, Server, random};
    use crate::{Account, Profile, sync};

    fn setup() -> (Server, Cache) {
        let keys = Keys::generate(&mut random);
        (
            Server::new(keys.clone()),
            Cache::sealed(keys, vec![], Access::OnlyMyDevices),
        )
    }

    fn task(group: &Group, title: &str, seq: i64) -> Value {
        let data =
            json!({"id":"task","projectId":"list","title":title,"createdAt":1,"updatedAt":1});
        let shared = taskies_crypto::seal_part(
            &group.keys,
            &mut random,
            Part::Shared,
            "tasks",
            "task",
            &data,
        )
        .expect("seal");
        let record = Shared {
            list: "list".into(),
            group: group.id.clone(),
            shared,
            own: None,
        };
        json!({"cursor":seq, "shares":[{"id":"list","role":"editor","group":group.id}], "pull":[{"kind":"tasks","id":"task","seq":seq,"data":record}]})
    }

    fn call() -> Call {
        Call {
            id: json!(1),
            name: "list_projects".into(),
            arguments: json!({}),
            resource: None,
        }
    }

    fn run(server: &Server, cache: &mut Cache) {
        let result = sync::run(server, "token", cache, &call())
            .now_or_never()
            .expect("ready")
            .expect("sync");
        assert!(matches!(result, Outcome::Done(_)));
    }

    #[test]
    fn one_request_opens_every_list() {
        let (mut server, mut cache) = setup();
        for _ in 0..3 {
            server.create(true);
        }
        server.read(&mut cache).expect("first round");
        assert_eq!(cache.before_records().len(), 3);
        assert_eq!(server.calls.swap(0, Ordering::Relaxed), 3);
        server.read(&mut cache).expect("second round");
        assert_eq!(server.calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_list_that_nobody_shares_opens() {
        let (mut server, mut cache) = setup();
        let group = server.create(false);
        let data = json!({"id":"list","name":"Travel","createdAt":1,"updatedAt":1});
        let shared = taskies_crypto::seal_part(
            &group.keys,
            &mut random,
            Part::Shared,
            "projects",
            "list",
            &data,
        )
        .expect("seal");
        let own = taskies_crypto::seal_part(
            &server.keys,
            &mut random,
            Part::Own,
            "projects",
            "list",
            &json!({"group":group.id}),
        )
        .expect("seal");
        let record = Shared {
            list: "list".into(),
            group: group.id,
            shared,
            own: Some(own),
        };
        *server.pull.lock().expect("pull") =
            json!({"cursor":1,"pull":[{"kind":"projects","id":"list","seq":1,"data":record}]});
        run(&server, &mut cache);
        assert_eq!(
            cache.records()[0].data.as_ref().expect("project")["name"],
            "Travel"
        );
        cache.discard_records();
        assert!(cache.before_records().is_empty());
        server.calls.store(0, Ordering::Relaxed);
        server.read(&mut cache).expect("fresh round");
        assert_eq!(server.calls.load(Ordering::Relaxed), 3);
    }

    fn replaced() -> (Server, Cache, Group) {
        let (mut server, mut cache) = setup();
        let old = server.create(true);
        *server.pull.lock().expect("pull") = task(&old, "Milk", 1);
        run(&server, &mut cache);
        server.plan(&[Operation::Renew {
            group: old.id.clone(),
        }]);
        run(&server, &mut cache);
        assert_ne!(cache.before_records()[&old.id], old.keys.kid().to_string());
        (server, cache, old)
    }

    #[test]
    fn a_change_under_a_replaced_key_is_refused() {
        let (_, mut cache, old) = replaced();
        cache.pull(&task(&old, "Bread", 2)).expect("pull");
        assert_eq!(cache.take_skipped(), 1);
        let data = cache.records()[0].data.clone();
        assert_eq!(data.as_ref().expect("original")["title"], "Milk");
        let put = taskies_tools::Put {
            kind: "tasks".into(),
            id: "task".into(),
            data,
            updated_at: 3,
        };
        let puts = [put];
        assert_eq!(
            cache.changes(&puts, &mut random).expect("push")[0]["base"],
            1
        );
        cache.pull(&task(&old, "Milk", 3)).expect("repeat");
        assert_eq!(cache.take_skipped(), 0);
        assert_eq!(
            cache.changes(&puts, &mut random).expect("push")[0]["base"],
            3
        );
    }

    #[test]
    fn a_failed_request_keeps_what_was_read() {
        let (server, mut cache, old) = replaced();
        server.fail.store(true, Ordering::Relaxed);
        assert!(matches!(
            server.read(&mut cache),
            Err(BridgeError::Network(_))
        ));
        server.read(&mut cache).expect("recovered");
        cache.pull(&task(&old, "Bread", 2)).expect("pull");
        assert_eq!(cache.take_skipped(), 1);
        assert_eq!(
            cache.records()[0].data.as_ref().expect("copy")["title"],
            "Milk"
        );
    }

    #[test]
    fn a_key_replaced_during_the_pull_still_counts() {
        let (mut server, mut cache) = setup();
        let old = server.create(true);
        server.read(&mut cache).expect("round");
        let before = cache.before_records();
        server.plan(&[Operation::Renew {
            group: old.id.clone(),
        }]);
        server.read(&mut cache).expect("refresh");
        cache.after_records(&before);
        cache.pull(&task(&old, "Milk", 1)).expect("pull");
        assert_eq!(cache.records().len(), 1);
    }

    #[test]
    fn a_key_made_after_the_round_is_read_once_more() {
        let (mut server, mut cache) = setup();
        let group = server.create(true);
        let mut first = server.page.clone();
        first.position = 0;
        first.groups.clear();
        *server.first.lock().expect("first") = Some(first);
        *server.pull.lock().expect("pull") = task(&group, "Milk", 1);
        run(&server, &mut cache);
        assert_eq!(server.calls.load(Ordering::Relaxed), 5);
        assert_eq!(cache.records().len(), 1);
    }

    #[test]
    fn a_replaced_account_key_brings_no_sharing_key() {
        let (server, mut cache) = setup();
        server.read(&mut cache).expect("same key");
        let mut next = Cache::sealed(
            Keys::generate(&mut random),
            vec![server.keys.clone()],
            Access::OnlyMyDevices,
        );
        assert!(matches!(
            server.read(&mut next),
            Err(BridgeError::Refused(_))
        ));
    }

    #[test]
    fn an_earlier_sharing_key_makes_no_groups() {
        let (mut server, _) = setup();
        let group = server.create(true);
        let previous = server.identity.clone();
        let retired = server.keys.clone();
        server.keys = Keys::generate(&mut random);
        server.page.kid = server.keys.kid().to_string();
        for known in [true, false] {
            if !known {
                server.trust = Trust::new();
            }
            server.identity = server
                .trust
                .replace(&mut random, &previous)
                .expect("replacement");
            let mut cache = Cache::sealed(
                server.keys.clone(),
                vec![retired.clone()],
                Access::OnlyMyDevices,
            );
            cache.pull(&task(&group, "Milk", 1)).expect("pull");
            assert_eq!(cache.wanted(), BTreeSet::from([group.id.clone()]));
            server.read(&mut cache).expect("round");
            cache.retry();
            assert_eq!(cache.before_records().contains_key(&group.id), known);
            assert_eq!(!cache.records().is_empty(), known);
        }
    }

    #[test]
    fn an_earlier_sharing_key_does_not_come_back() {
        let (mut server, mut cache) = setup();
        server.page.revision = 3;
        server.read(&mut cache).expect("first");
        server.page.revision = 2;
        assert!(matches!(
            server.read(&mut cache),
            Err(BridgeError::Restored)
        ));
        let (other, mut fresh) = setup();
        fresh.sharing = cache.sharing;
        other.read(&mut fresh).expect("new account key");
    }

    fn restore(access: Access) -> BridgeResult<()> {
        let (mut server, _) = setup();
        let mut profile = Profile::default();
        if access == Access::Server {
            let public = ServerKey::new(&[1; 32]);
            let header = server
                .keys
                .create(
                    &mut random,
                    &server.identity,
                    vec![],
                    Some(public.public()),
                    1,
                )
                .expect("vault")
                .header();
            let Standing::Ready(memory) =
                standing(Some(&server.keys), &Memory::new(), Some(&header), &[]).expect("standing")
            else {
                panic!("closed")
            };
            profile.memory = memory;
        }
        let mut account = Account::default();
        let mut invoke = |server: &Server| {
            account
                .run(server, &mut profile, server.keys.clone(), &call())
                .now_or_never()
                .expect("ready")
        };
        invoke(&server)?;
        server.page.history = rsauth::vault::new_id(&mut random);
        server.calls.store(0, Ordering::Relaxed);
        invoke(&server)?;
        assert_eq!(server.calls.load(Ordering::Relaxed), 6);
        Ok(())
    }

    #[test]
    fn an_older_server_state_stops_the_tools() {
        assert!(matches!(
            restore(Access::OnlyMyDevices),
            Err(BridgeError::Restored)
        ));
    }

    #[test]
    fn the_tools_start_over_when_the_server_can_open() {
        restore(Access::Server).expect("restart");
    }
}
