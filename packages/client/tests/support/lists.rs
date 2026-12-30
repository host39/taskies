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
        Cache::sealed(keys, vec![], Access::EndToEnd),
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
    json!({"cursor":seq, "shares":[], "pull":[{"kind":"tasks","id":"task","seq":seq,"data":record}]})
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
    for id in ["a", "b", "c"] {
        server.create(id, true);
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
    let group = server.create("list", false);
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
    .expect("seal proof");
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
    let old = server.create("list", true);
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
    let old = server.create("list", true);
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
    let group = server.create("list", true);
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
        Access::EndToEnd,
    );
    assert!(matches!(
        server.read(&mut next),
        Err(BridgeError::Refused(_))
    ));
}

#[test]
fn an_earlier_sharing_key_makes_no_groups() {
    let (mut server, _) = setup();
    let group = server.create("list", true);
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
        let mut cache = Cache::sealed(server.keys.clone(), vec![retired.clone()], Access::EndToEnd);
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
        restore(Access::EndToEnd),
        Err(BridgeError::Restored)
    ));
}

#[test]
fn the_tools_start_over_when_the_server_can_open() {
    restore(Access::Server).expect("restart");
}

fn project() -> taskies_tools::Put {
    taskies_tools::Put {
        kind: "projects".into(),
        id: "list".into(),
        data: Some(json!({"id":"list","name":"Travel","createdAt":1,"updatedAt":1})),
        updated_at: 1,
    }
}

#[test]
fn a_new_list_creates_one_key_before_its_first_push() {
    let (server, mut cache) = setup();
    let puts = [
        project(),
        taskies_tools::Put {
            kind: "tasks".into(),
            id: "milk".into(),
            data: Some(
                json!({"id":"milk","projectId":"list","title":"Milk","createdAt":1,"updatedAt":1}),
            ),
            updated_at: 1,
        },
    ];
    cache
        .prepare_keys(&server, "token", &puts)
        .now_or_never()
        .expect("ready")
        .expect("keys");
    assert_eq!(server.calls.load(Ordering::Relaxed), 4);
    let changes = cache.changes(&puts, &mut random).expect("changes");
    let list = taskies_crypto::parse_shared(&changes[0]["data"]).expect("project");
    let task = taskies_crypto::parse_shared(&changes[1]["data"]).expect("task");
    assert_eq!(list.group, list_group(crate::support::ACCOUNT, "list"));
    assert_eq!(list.group, task.group);
    assert_eq!(list.shared.kid, task.shared.kid);
    let proof = taskies_crypto::open_part(
        &server.keys,
        Part::Own,
        "projects",
        "list",
        list.own.as_ref().expect("project owner proof"),
    )
    .expect("open proof");
    assert_eq!(proof, json!({"group":list.group}));
    assert!(task.own.is_none());
}

#[test]
fn a_racing_device_uses_the_committed_key() {
    let (mut server, mut cache) = setup();
    let group = server.create("list", false);
    let mut stale = server.page.clone();
    stale.groups.clear();
    stale.position = 0;
    *server.first.lock().expect("first") = Some(stale);
    let puts = [project()];
    cache
        .prepare_keys(&server, "token", &puts)
        .now_or_never()
        .expect("ready")
        .expect("retry");
    assert_eq!(server.calls.load(Ordering::Relaxed), 5);
    let changes = cache.changes(&puts, &mut random).expect("changes");
    let list = taskies_crypto::parse_shared(&changes[0]["data"]).expect("project");
    assert_eq!(list.shared.kid, group.keys.kid().to_string());
}

#[test]
fn a_verified_owner_cannot_be_redirected_by_a_share() {
    let (mut server, mut cache) = setup();
    let mine = server.create("list", true);
    let other = server.join("list");
    server.read(&mut cache).expect("keys");
    cache.pull(&task(&mine, "Milk", 1)).expect("pull");
    assert_eq!(cache.records().len(), 1);
    cache.pull(&json!({"shares":[{"id":"list","owner":crate::support::OWNER,"role":"editor","group":other.id}]})).expect("false share");
    let changes = cache.changes(&[project()], &mut random).expect("changes");
    let list = taskies_crypto::parse_shared(&changes[0]["data"]).expect("project");
    assert_eq!(list.group, mine.id);
}

#[test]
fn the_add_project_tool_commits_the_private_group_before_sync() {
    let (server, mut cache) = setup();
    let mut add = call();
    add.name = "add_project".into();
    add.arguments = json!({"name":"Travel"});
    let outcome = sync::run(&server, "token", &mut cache, &add)
        .now_or_never()
        .expect("ready")
        .expect("sync");
    assert!(matches!(outcome, Outcome::Done(_)));
    assert_eq!(cache.cursor, 1);
    let records = cache.records();
    assert_eq!(records.len(), 1);
    assert!(!records[0].joined);
    assert_eq!(records[0].data.as_ref().expect("project")["name"], "Travel");
}

#[test]
fn the_account_proof_wins_over_share_hints_and_stays_private() {
    let (mut server, mut cache) = setup();
    let mine = server.create("list", false);
    let theirs = server.join("list");
    server.read(&mut cache).expect("keys");
    let changes = cache.changes(&[project()], &mut random).expect("changes");
    let mut row = changes[0].clone();
    row["seq"] = json!(1);
    let share =
        json!({"id":"list","role":"editor","owner":crate::support::OWNER,"group":theirs.id});
    let earlier = task(&mine, "Milk", 1);
    cache
        .pull(&json!({"shares":[share],"pull":earlier["pull"]}))
        .expect("task first");
    assert_eq!(cache.waiting(), 1);
    cache
        .pull(&json!({"shares":[share],"pull":[row]}))
        .expect("project");
    cache.retry();
    let accepted = cache.records();
    assert_eq!(accepted.len(), 2);
    assert_eq!(cache.waiting(), 0);
    assert!(!accepted[0].joined);
    assert!(
        accepted[0]
            .data
            .as_ref()
            .expect("project")
            .get("group")
            .is_none()
    );
    let wrong = taskies_crypto::seal_part(
        &server.keys,
        &mut random,
        Part::Own,
        "projects",
        "list",
        &json!({"group":theirs.id}),
    )
    .expect("seal");
    for proof in [Value::Null, json!(wrong)] {
        row["data"]["own"] = proof;
        row["seq"] = json!(2);
        cache
            .pull(&json!({"shares":[share],"pull":[row]}))
            .expect("pull");
        assert_eq!(cache.take_skipped(), 1);
        let write = cache.changes(&[project()], &mut random).expect("change");
        assert_eq!(write[0]["base"], 1);
        assert_eq!(write[0]["data"]["group"], mine.id);
    }
}
