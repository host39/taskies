use super::*;
use futures_util::FutureExt;
use rsauth::vault::{Memory, Operation, Standing, standing};
use rsauth_vault::ServerKey;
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
    let data = json!({"id":"task","projectId":"list","title":title,"createdAt":1,"updatedAt":1});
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
