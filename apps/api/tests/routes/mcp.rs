//! The MCP app (`apps/mcp`, `docs/mcp.md`) against the real routes over a socket. The API has
//! no MCP endpoint of its own: both transports of `taskies-mcp` are sync clients of
//! `POST /api/v1/sync`, and these tests check that from the outside.

use std::collections::HashMap;
use std::path::PathBuf;

use axum::Router;
use axum::http::StatusCode;
use rsauth::opaque::generate_setup;
use rsauth::testing::{FakeVerifier, Fakes};
use rsauth::vault::{DataKey, Keys, Kid, Memory, RecoveryKey, Standing, new_id, standing};
use rsauth::{NewAccounts, bind_to_server};
use serde_json::{Value, json};
use taskies_client::{Api, records::Cache, sync};
use taskies_crypto::{Part, Shared, list_group, parse_shared, seal_part};
use taskies_mcp::{Bridge, Profile, Store};

use crate::helpers::testing::{
    PASSWORD, PUBLIC_URL, app, call, is_sealed_record, listen, lock_out, opaque_app, opaque_app_on,
    opaque_sign_up, reach, sign_up, signin_app_at,
};

fn rpc(id: i64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn tool(id: i64, name: &str, arguments: Value) -> Value {
    rpc(
        id,
        "tools/call",
        json!({ "name": name, "arguments": arguments }),
    )
}

fn text(answer: &Value) -> &str {
    answer["result"]["content"][0]["text"]
        .as_str()
        .expect("text")
}

async fn bridge_project(bridge: &mut Bridge, name: &str) {
    let request = tool(98, "add_project", json!({ "name": name }));
    let answer = bridge.line(&request.to_string()).await.expect("project");
    assert_eq!(answer["result"]["isError"], false, "{answer}");
}

/// Gives `token`'s account a key vault and returns its keys.
async fn encrypt(app: &Router, token: &str) -> Keys {
    let mut counter = 0u8;
    let mut source = |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(1);
            *byte = counter;
        }
    };
    let keys = Keys::new(DataKey::new([9; 32]), Kid::new([7; 16]));
    let id = new_id(&mut source);
    let recovery = RecoveryKey::generate(&mut source);
    let slot = keys
        .recovery(&mut source, &id, "Recovery key", &recovery)
        .expect("slot");
    let identity = crate::helpers::testing::vault_identity(app, token, &mut source).await;
    let vault = keys
        .create(&mut source, &identity, vec![slot], None, 1)
        .expect("vault");
    let vault = serde_json::to_value(vault).expect("json");
    let response = call(app, "POST", "/api/auth/vault", Some(token), Some(vault)).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    keys
}

fn folder(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "taskies-mcp-{name}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ))
}

#[tokio::test]
async fn a_task_added_by_mcp_can_be_completed_by_the_app() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let address = listen(&app).await;
    let keys = encrypt(&app, &token).await;
    let folder = folder("synced-project");
    let store = Store::File(folder.join("default.json"));
    let mut profile = Profile::default();
    profile.server = format!("http://{address}/");
    profile.token = token.clone();
    profile.keys = Some(keys.export().to_string());
    store.save(&profile).expect("profile");
    let mut bridge = Bridge::new(store);

    let no_list = tool(1, "add_task", json!({ "text": "Buy oats @groceries" }));
    let refused = bridge.line(&no_list.to_string()).await.expect("answer");
    assert_eq!(refused["result"]["isError"], true, "{refused}");
    assert!(text(&refused).contains("Choose a synced project"));
    let empty = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(empty.body["pull"], json!([]));

    bridge_project(&mut bridge, "Groceries").await;
    for (argument, field) in [
        (
            json!({ "text": "Buy oats #Groceries", "sectionId": "missing" }),
            "sectionId",
        ),
        (
            json!({ "text": "Buy oats", "projectId": "inbox" }),
            "projectId",
        ),
    ] {
        let invalid = tool(2, "add_task", argument);
        let refused = bridge.line(&invalid.to_string()).await.expect("answer");
        assert_eq!(refused["result"]["isError"], true, "{refused}");
        assert!(text(&refused).contains(field), "{refused}");
    }
    let add = tool(3, "add_task", json!({ "text": "Buy oats #Groceries" }));
    let added = bridge.line(&add.to_string()).await.expect("answer");
    assert_eq!(added["result"]["isError"], false, "{added}");
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    let records = pulled.body["pull"].as_array().expect("records");
    assert_eq!(records.len(), 2, "one synced project and task");
    let row = records
        .iter()
        .find(|row| row["kind"] == "tasks")
        .expect("task");
    let envelope = parse_shared(&row["data"]).expect("task has a list envelope");
    let server = reach(address);
    let mut device = Cache::sealed(keys, vec![], rsauth::vault::Access::EndToEnd);
    device
        .read_keys(&server, &token)
        .await
        .expect("read list key");
    device.pull(&pulled.body).expect("pull");
    let opened = device
        .records()
        .into_iter()
        .find(|item| item.kind == "tasks")
        .expect("opened task");
    let task: taskies_domain::Task =
        serde_json::from_value(opened.data.expect("data")).expect("task");
    assert_ne!(task.project_id, "inbox");
    assert_eq!(envelope.list, task.project_id);

    // Apply the same domain completion the app uses, then push it with the app's sync route.
    let id = task.id.clone();
    let now = task.updated_at + 1_000;
    let local = "2026-12-25T10:00:00".parse().expect("clock");
    let completion = taskies_domain::tree::complete(&[task], &id, now, local).expect("completed");
    let change = taskies_tools::Put {
        kind: "tasks".into(),
        id: id.clone(),
        data: Some(json!(completion.changed[0])),
        updated_at: now,
    };
    let push = device
        .changes(&[change], &mut |bytes: &mut [u8]| server.fill(bytes))
        .expect("seal");
    assert_eq!(push[0]["base"], row["seq"]);
    let pushed = call(
        &app,
        "POST",
        "/api/v1/sync",
        Some(&token),
        Some(json!({ "push": push })),
    )
    .await;
    assert_eq!(
        pushed.body["accepted"].as_array().expect("accepted").len(),
        1,
        "{}",
        pushed.body
    );
    let get = tool(4, "get_task", json!({ "id": id }));
    let read = bridge.line(&get.to_string()).await.expect("answer");
    assert_eq!(
        read["result"]["structuredContent"]["task"]["completed"], true,
        "{read}"
    );
    let _ = std::fs::remove_dir_all(folder);
}

/// A first sign-in and the sharing identity that came with it.
async fn sharing_account(
    app: &Router,
    server: &taskies_mcp::client::Server,
    token: &str,
) -> (Keys, rsauth::vault::Identity, rsauth::vault::Trust, i64) {
    use rsauth::vault::{Access, Sharing};

    let memory = Memory::default();
    sync::setup(server, token, &memory)
        .await
        .expect("first sign-in");
    let (keys, checked) = sync::follow(server, token, None, &memory)
        .await
        .expect("open");
    assert_eq!(checked.access(), Some(Access::Server));
    let me = call(app, "GET", "/api/auth/me", Some(token), None).await;
    let id = me.body["data"]["id"].as_str().expect("id");
    let sharing = call(app, "GET", "/api/auth/sharing", Some(token), None).await;
    let sharing: Sharing = serde_json::from_value(sharing.body["data"].clone()).expect("sharing");
    let (identity, trust) = sharing
        .open(&keys, id, 0, Access::Server)
        .expect("identity");
    (keys, identity, trust, sharing.revision)
}

#[tokio::test]
async fn quick_add_uses_own_list_names_and_requires_a_choice_on_ties() {
    use rsauth::vault::{Access, Caller, KeyRing, Operation, People, Planned};

    let app = opaque_app().await;
    let owner = opaque_sign_up(&app, "owner", PASSWORD).await;
    let member = opaque_sign_up(&app, "member", PASSWORD).await;
    let address = listen(&app).await;
    let server = reach(address);
    let mut random = |bytes: &mut [u8]| server.fill(bytes);
    let (keys, identity, trust, revision) = sharing_account(&app, &server, &owner).await;
    let (member_keys, other, _, _) = sharing_account(&app, &server, &member).await;
    let member_id = other.account().to_owned();
    let group_id = list_group(identity.account(), "a-shared");
    let caller = Caller {
        identity: &identity,
        keys: &keys,
        access: Access::Server,
    };
    let operations = [
        Operation::Create {
            group: group_id.clone(),
            parent: None,
        },
        Operation::Share {
            group: group_id.clone(),
            people: vec![member_id.clone()],
            inside: vec![],
        },
    ];
    let people = People::from([(member_id, Some(other.public()))]);
    let Planned::Ready(plan) = KeyRing::new()
        .plan(
            &mut random,
            caller,
            (&trust, revision),
            &operations,
            &people,
        )
        .expect("plan a shared group")
    else {
        panic!("expected a group change");
    };
    let created = call(
        &app,
        "POST",
        "/api/v1/lists/keys",
        Some(&owner),
        Some(json!({ "keys": plan.request(), "lists": ["a-shared"] })),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.body);
    let accepted = call(
        &app,
        "POST",
        &format!("/api/auth/sharing/groups/{group_id}/accept"),
        Some(&member),
        None,
    )
    .await;
    assert_eq!(accepted.status, StatusCode::NO_CONTENT, "{}", accepted.body);

    let sync = "/api/v1/sync";
    let project = |id: &str, name: &str, order: i32| taskies_tools::Put {
        kind: "projects".into(),
        id: id.into(),
        updated_at: 1,
        data: Some(
            json!({ "id": id, "name": name, "order": order, "createdAt": 1, "updatedAt": 1 }),
        ),
    };
    let section = taskies_tools::Put {
        kind: "sections".into(),
        id: "shared-login".into(),
        updated_at: 1,
        data: Some(json!({
            "id": "shared-login", "projectId": "a-shared", "name": "login",
            "createdAt": 1, "updatedAt": 1,
        })),
    };
    let seed = |put: &taskies_tools::Put,
                list: &str,
                group: &str,
                group_key: &Keys,
                account_key: &Keys| {
        let part = |keys, part, data: &Value| {
            seal_part(
                keys,
                &mut |bytes: &mut [u8]| server.fill(bytes),
                part,
                &put.kind,
                &put.id,
                data,
            )
            .expect("seal fixture")
        };
        let shared = part(
            group_key,
            Part::Shared,
            put.data.as_ref().expect("fixture data"),
        );
        let own = (put.kind == "projects")
            .then(|| part(account_key, Part::Own, &json!({ "group": group })));
        json!({
            "kind": put.kind, "id": put.id, "updatedAt": put.updated_at,
            "data": Shared { list: list.into(), group: group.into(), shared, own },
        })
    };
    let shared_key = plan.group(&group_id).expect("shared group").keys();
    let push = [
        seed(
            &project("a-shared", "Work", 0),
            "a-shared",
            &group_id,
            shared_key,
            &keys,
        ),
        seed(&section, "a-shared", &group_id, shared_key, &keys),
    ];
    let shared = call(
        &app,
        "POST",
        sync,
        Some(&owner),
        Some(json!({ "push": push })),
    )
    .await;
    assert_eq!(shared.status, StatusCode::OK, "{}", shared.body);
    assert_eq!(
        shared.body["accepted"].as_array().expect("accepted").len(),
        2,
        "{}",
        shared.body
    );

    let person = call(
        &app,
        "POST",
        "/api/v1/lists/a-shared/people",
        Some(&owner),
        Some(json!({ "account": "member" })),
    )
    .await;
    assert_eq!(person.status, StatusCode::OK, "{}", person.body);
    let invite = call(
        &app,
        "POST",
        "/api/v1/lists/a-shared/members",
        Some(&owner),
        Some(json!({ "id": person.body["id"], "account": "member", "role": "editor" })),
    )
    .await;
    assert_eq!(invite.status, StatusCode::CREATED, "{}", invite.body);
    let invites = call(&app, "GET", "/api/v1/invitations", Some(&member), None).await;
    let id = invites.body["items"][0]["id"]
        .as_str()
        .expect("invitation id");
    let accept = call(
        &app,
        "POST",
        &format!("/api/v1/invitations/{id}/accept"),
        Some(&member),
        None,
    )
    .await;
    assert_eq!(accept.status, StatusCode::NO_CONTENT, "{}", accept.body);

    let (_, member_identity, member_trust, member_revision) =
        sharing_account(&app, &server, &member).await;
    let private_lists = [
        project("z-mine", "Work", 9),
        project("option-one", "Ideas", 10),
        project("option-two", "Ideas", 11),
    ];
    let groups = private_lists
        .each_ref()
        .map(|put| list_group(member_identity.account(), &put.id));
    let operations = groups.each_ref().map(|group| Operation::Create {
        group: group.clone(),
        parent: None,
    });
    let Planned::Ready(private) = KeyRing::new()
        .plan(
            &mut random,
            Caller {
                identity: &member_identity,
                keys: &member_keys,
                access: Access::Server,
            },
            (&member_trust, member_revision),
            &operations,
            &People::default(),
        )
        .expect("plan private groups")
    else {
        panic!("expected private group creations");
    };
    let created = call(
        &app,
        "POST",
        "/api/v1/lists/keys",
        Some(&member),
        Some(json!({
            "keys": private.request(),
            "lists": private_lists.each_ref().map(|row| &row.id),
        })),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.body);
    let push: Vec<_> = private_lists
        .iter()
        .zip(&groups)
        .map(|(put, group)| {
            let key = private.group(group).expect("private group").keys();
            seed(put, &put.id, group, key, &member_keys)
        })
        .collect();
    let own = call(
        &app,
        "POST",
        sync,
        Some(&member),
        Some(json!({ "push": push })),
    )
    .await;
    assert_eq!(own.status, StatusCode::OK, "{}", own.body);
    assert_eq!(
        own.body["accepted"].as_array().expect("accepted").len(),
        3,
        "{}",
        own.body
    );
    let before = own.body["cursor"].as_i64().expect("cursor");

    let folder = folder("quick-add-lists");
    let path = folder.join("default.json");
    Store::File(path.clone())
        .save(&Profile {
            server: format!("http://{address}/"),
            token: member.clone(),
            keys: None,
            memory: Memory::default(),
            sharing: None,
        })
        .expect("profile");
    let mut bridge = Bridge::new(Store::File(path));

    let request = tool(1, "add_task", json!({ "text": "Draft @new #Ideas" }));
    let answer = bridge.line(&request.to_string()).await.expect("answer");
    let result = &answer["result"]["structuredContent"];
    assert_eq!(
        result["projectChoices"],
        json!([
            { "projectId": "option-one", "name": "Ideas", "shared": false },
            { "projectId": "option-two", "name": "Ideas", "shared": false },
        ]),
        "{answer}"
    );
    let pull = call(
        &app,
        "POST",
        sync,
        Some(&member),
        Some(json!({ "cursor": before })),
    )
    .await;
    assert_eq!(
        pull.body["pull"],
        json!([]),
        "an unresolved task writes nothing"
    );

    for (index, input, title, list, section) in [
        (
            2,
            json!({ "text": "Ask for a raise #Work" }),
            "Ask for a raise",
            "z-mine",
            Value::Null,
        ),
        (
            3,
            json!({ "text": "Fix the /login page before the audit", "projectId": "z-mine" }),
            "Fix the /login page before the audit",
            "z-mine",
            Value::Null,
        ),
        (
            4,
            json!({ "text": "Draft #Ideas", "projectId": "option-two" }),
            "Draft",
            "option-two",
            Value::Null,
        ),
        (
            5,
            json!({ "text": "Update /login", "projectId": "a-shared" }),
            "Update",
            "a-shared",
            json!("shared-login"),
        ),
    ] {
        let request = tool(index, "add_task", input);
        let answer = bridge.line(&request.to_string()).await.expect("answer");
        let task = &answer["result"]["structuredContent"]["task"];
        assert_eq!(task["title"], title, "{answer}");
        assert_eq!(task["projectId"], list, "{answer}");
        assert_eq!(task["sectionId"], section, "{answer}");
    }

    let theirs = call(
        &app,
        "POST",
        sync,
        Some(&owner),
        Some(json!({ "cursor": 0 })),
    )
    .await;
    assert!(!theirs.body.to_string().contains("Update"));
    let mut shared_cache = Cache::sealed(keys, vec![], Access::Server);
    shared_cache
        .read_keys(&server, &owner)
        .await
        .expect("read the owner's list key");
    shared_cache.pull(&theirs.body).expect("pull shared writes");
    let tasks: Vec<_> = shared_cache
        .records()
        .into_iter()
        .filter(|record| record.kind == "tasks")
        .map(|record| record.data.expect("data")["title"].clone())
        .collect();
    assert_eq!(tasks, [json!("Update")]);
    let _ = std::fs::remove_dir_all(folder);
}

/// The stdio bridge runs the same tools with a local key or with a server-openable vault.
#[tokio::test]
async fn the_bridge_serves_both_vault_access_modes() {
    let app = opaque_app().await;
    let token = opaque_sign_up(&app, "alice", PASSWORD).await;
    let keys = encrypt(&app, &token).await;
    let address = listen(&app).await;
    let folder = folder("bridge");
    let path = folder.join("default.json");
    let vault = call(&app, "GET", "/api/auth/vault", Some(&token), None).await;
    let header = serde_json::from_value(vault.body["data"].clone()).expect("header");
    let Standing::Ready(memory) =
        standing(Some(&keys), &Memory::default(), Some(&header), &[]).expect("vault standing")
    else {
        panic!("the held key must open the vault");
    };
    let profile = Profile {
        server: format!("http://{address}/"),
        token: token.clone(),
        keys: Some(keys.export().to_string()),
        memory,
        sharing: None,
    };
    Store::File(path.clone()).save(&profile).expect("profile");

    let add = tool(1, "add_task", json!({ "text": "Buy oat milk #Groceries" }));
    let mut bridge = Bridge::new(Store::File(path.clone()));
    bridge_project(&mut bridge, "Groceries").await;
    let answer = bridge.line(&add.to_string()).await.expect("answer");
    assert_eq!(answer["result"]["isError"], false, "{answer}");

    // A new bridge reads it back from the server and decrypts it.
    let search = tool(2, "search_tasks", json!({ "text": "oat" }));
    let mut fresh = Bridge::new(Store::File(path.clone()));
    let answer = fresh.line(&search.to_string()).await.expect("answer");
    assert!(text(&answer).contains("Buy oat milk"), "{answer}");

    // The server holds envelopes only.
    let pulled = call(
        &app,
        "POST",
        "/api/v1/sync",
        Some(&token),
        Some(json!({ "cursor": 0 })),
    )
    .await;
    let records = pulled.body["pull"].as_array().expect("pull");
    assert!(!records.is_empty());
    assert!(
        records
            .iter()
            .all(|record| is_sealed_record(&record["data"])),
        "{}",
        pulled.body
    );
    assert!(!pulled.body.to_string().contains("oat milk"));

    // The API has no MCP endpoint any more.
    let response = call(&app, "POST", "/api/mcp", Some(&token), Some(search.clone())).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);

    // The old record tool is gone from the bridge as well.
    let raw = tool(5, "encrypted_sync", json!({ "push": [] }));
    let answer = fresh.line(&raw.to_string()).await.expect("answer");
    assert!(
        answer["error"].is_object() || answer["result"]["isError"] == true,
        "{answer}"
    );

    // A locked device answers without asking the server, and says how to unlock.
    let mut locked = profile.clone();
    locked.keys = None;
    Store::File(path.clone()).save(&locked).expect("profile");
    let answer = Bridge::new(Store::File(path.clone()))
        .line(&add.to_string())
        .await
        .expect("answer");
    assert_eq!(answer["result"]["isError"], true);
    assert!(text(&answer).contains("locked"));

    // A device that never unlocked finds the vault and refuses: also "locked".
    locked.memory = Memory::default();
    Store::File(path.clone()).save(&locked).expect("profile");
    let answer = Bridge::new(Store::File(path.clone()))
        .line(&add.to_string())
        .await
        .expect("answer");
    assert_eq!(answer["result"]["isError"], true);
    assert!(text(&answer).contains("locked"));

    // A brand-new account starts with a server-openable vault, still using envelopes.
    let bob = opaque_sign_up(&app, "bob", PASSWORD).await;
    sync::setup(&reach(address), &bob, &Memory::default())
        .await
        .expect("first sign-in");
    let managed = Profile {
        server: format!("http://{address}/"),
        token: bob.clone(),
        keys: None,
        memory: Memory::default(),
        sharing: None,
    };
    Store::File(path.clone()).save(&managed).expect("profile");
    let mut bridge = Bridge::new(Store::File(path.clone()));
    bridge_project(&mut bridge, "Groceries").await;
    let answer = bridge.line(&add.to_string()).await.expect("answer");
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let answer = bridge.line(&search.to_string()).await.expect("answer");
    assert!(text(&answer).contains("Buy oat milk"), "{answer}");
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&bob), Some(json!({}))).await;
    assert!(!pulled.body.to_string().contains("oat milk"));
    assert!(
        pulled.body["pull"]
            .as_array()
            .expect("pull")
            .iter()
            .any(|row| is_sealed_record(&row["data"]))
    );

    // A fresh device with only a session opens the same data through the server.
    Store::File(path.clone()).save(&managed).expect("profile");
    let answer = Bridge::new(Store::File(path.clone()))
        .line(&search.to_string())
        .await
        .expect("answer");
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    assert!(text(&answer).contains("Buy oat milk"), "{answer}");
    let _ = std::fs::remove_dir_all(folder);
}

/// A device holding the old key cannot write after the account starts over.
#[tokio::test]
async fn the_bridge_stops_when_the_account_starts_over() {
    let app = opaque_app().await;
    let token = opaque_sign_up(&app, "alice", PASSWORD).await;
    let keys = encrypt(&app, &token).await;
    let folder = folder("ended");
    let path = folder.join("mcp.json");
    let mut profile = Profile::default();
    profile.server = format!("http://{}", listen(&app).await);
    profile.token = token.clone();
    profile.keys = Some(keys.export().to_string());
    let vault = call(&app, "GET", "/api/auth/vault", Some(&token), None).await;
    let header = serde_json::from_value(vault.body["data"].clone()).expect("header");
    let Standing::Ready(memory) =
        standing(Some(&keys), &Memory::default(), Some(&header), &[]).expect("vault standing")
    else {
        panic!("the held key must open the vault");
    };
    profile.memory = memory;
    Store::File(path.clone()).save(&profile).expect("profile");

    let uri = "/api/auth/vault/start-over";
    let ended = call(
        &app,
        "POST",
        uri,
        Some(&token),
        Some(json!({ "kid": header.kid })),
    )
    .await;
    assert!(ended.status.is_success(), "{}", ended.body);

    let add = tool(1, "add_task", json!({ "text": "Buy oat milk" }));
    let answer = Bridge::new(Store::File(path.clone()))
        .line(&add.to_string())
        .await
        .expect("answer");
    assert_eq!(answer["result"]["isError"], true);
    assert!(text(&answer).contains("started over"), "{answer}");
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(pulled.body["pull"], json!([]));
    let _ = std::fs::remove_dir_all(folder);
}

/// Drops the fields that differ between two runs of one script (ids and times).
fn comparable(value: &Value) -> Value {
    match value {
        Value::Object(map) => map
            .iter()
            .filter(|(key, _)| {
                !(key.as_str() == "id"
                    || key.ends_with("Id")
                    || key.ends_with("Ids")
                    || key.ends_with("At")
                    || key.as_str() == "deleted"
                    || key.as_str() == "changed"
                    || key.as_str() == "today")
            })
            .map(|(key, item)| (key.clone(), comparable(item)))
            .collect(),
        Value::Array(items) => Value::Array(items.iter().map(comparable).collect()),
        other => other.clone(),
    }
}

/// The same tools and record format work in both vault access modes.
#[tokio::test]
async fn every_tool_answers_alike_in_both_vault_access_modes() {
    let app = opaque_app().await;
    let managed = opaque_sign_up(&app, "managed", PASSWORD).await;
    let sealed = opaque_sign_up(&app, "sealed", PASSWORD).await;
    let keys = encrypt(&app, &sealed).await;
    let address = listen(&app).await;
    sync::setup(&reach(address), &managed, &Memory::default())
        .await
        .expect("first sign-in");
    let folder = folder("alike");
    let mut bridges = Vec::new();
    for (name, token, keys) in [
        ("managed", &managed, None),
        ("sealed", &sealed, Some(&keys)),
    ] {
        let path = folder.join(format!("{name}.json"));
        let profile = Profile {
            server: format!("http://{address}/"),
            token: token.clone(),
            keys: keys.map(|keys| keys.export().to_string()),
            memory: Memory::default(),
            sharing: None,
        };
        Store::File(path.clone()).save(&profile).expect("profile");
        bridges.push(Bridge::new(Store::File(path)));
    }

    // Steps name the task they act on by its title; its id differs between the accounts.
    let steps: Vec<(&str, Value, Option<&str>)> = vec![
        ("add_project", json!({ "name": "Home" }), None),
        ("add_task", json!({ "text": "Buy oat milk #Home" }), None),
        (
            "add_task",
            json!({ "text": "Call the plumber #Home" }),
            None,
        ),
        ("list_projects", json!({}), None),
        ("list_labels", json!({}), None),
        ("search_tasks", json!({ "text": "oat" }), None),
        ("get_task", json!({}), Some("Buy oat milk")),
        (
            "update_task",
            json!({ "title": "Buy almond milk" }),
            Some("Buy oat milk"),
        ),
        ("complete_task", json!({}), Some("Call the plumber")),
        ("search_tasks", json!({ "text": "milk" }), None),
        ("reopen_task", json!({}), Some("Call the plumber")),
        ("get_overdue", json!({}), None),
        ("add_project", json!({ "name": "Errands" }), None),
        ("add_label", json!({ "name": "shop" }), None),
        (
            "add_filter",
            json!({ "name": "Shop", "query": "@shop" }),
            None,
        ),
        ("list_filters", json!({}), None),
        ("list_time_entries", json!({}), None),
        ("list_attachments", json!({}), None),
        ("delete_task", json!({}), Some("Buy almond milk")),
        ("search_tasks", json!({ "text": "milk" }), None),
        ("get_task", json!({ "id": "missing" }), None),
    ];
    let mut ids: [HashMap<String, String>; 2] = Default::default();
    for (index, (name, arguments, target)) in steps.into_iter().enumerate() {
        let mut answers = Vec::new();
        for (bridge, ids) in bridges.iter_mut().zip(ids.iter_mut()) {
            let mut arguments = arguments.clone();
            if let Some(title) = target {
                arguments["id"] = json!(ids.get(title).expect("known task"));
            }
            let id = i64::try_from(index).expect("small");
            let message = tool(id, name, arguments);
            let answer = bridge.line(&message.to_string()).await.expect("answer");
            let result = &answer["result"];
            let task = &result["structuredContent"]["task"];
            if let (Some(title), Some(id)) = (task["title"].as_str(), task["id"].as_str()) {
                ids.insert(title.to_owned(), id.to_owned());
            }
            answers.push((
                result["isError"].clone(),
                comparable(&result["structuredContent"]),
            ));
        }
        assert_eq!(answers[0], answers[1], "step {index}: {name}");
        assert_eq!(
            answers[0].0,
            json!(name == "get_task" && target.is_none()),
            "step {index}: {name}"
        );
    }

    let pulled = call(&app, "POST", "/api/v1/sync", Some(&sealed), Some(json!({}))).await;
    let records = pulled.body["pull"].as_array().expect("pull");
    assert!(!records.is_empty());
    assert!(
        records
            .iter()
            .all(|record| record["data"].is_null() || is_sealed_record(&record["data"]))
    );
    assert!(!pulled.body.to_string().contains("plumber"));
    let pulled = call(
        &app,
        "POST",
        "/api/v1/sync",
        Some(&managed),
        Some(json!({})),
    )
    .await;
    assert!(!pulled.body.to_string().contains("plumber"));
    assert!(
        pulled.body["pull"]
            .as_array()
            .expect("pull")
            .iter()
            .all(|row| { row["data"].is_null() || is_sealed_record(&row["data"]) })
    );
    let _ = std::fs::remove_dir_all(folder);
}

/// `taskies-mcp login` signs in with a password over OPAQUE: the right password gets a session,
/// a wrong one or an unknown user is refused on the device, and nothing sends the password.
#[tokio::test]
async fn login_signs_in_over_opaque() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let address = listen(&app).await;
    let server = reach(address);

    let token = taskies_client::signin::moving(&server, "alice", PASSWORD, None, "test")
        .await
        .expect("signed in")
        .session
        .token;
    let status = call(
        &app,
        "GET",
        "/api/v1/sync/status",
        Some(token.as_str()),
        None,
    )
    .await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.body);

    for (username, password) in [("alice", "not the password at all"), ("nobody", PASSWORD)] {
        let refused =
            taskies_client::signin::moving(&server, username, password, None, "test").await;
        assert!(
            matches!(&refused, Err(taskies_client::BridgeError::Usage(message)) if message.contains("Wrong username or password")),
            "{username}"
        );
    }
}

#[tokio::test]
async fn a_known_device_stays_in_while_strangers_guess() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let server = reach(listen(&app).await);
    let signin = async |device: Option<&str>| {
        taskies_client::signin::password(&server, "alice", PASSWORD, device, "test").await
    };
    let device = signin(None).await.expect("signs in").device;
    assert!(device.is_some());

    lock_out(&app, "alice").await;
    assert!(signin(None).await.is_err());
    let signed = signin(device.as_deref()).await;
    signed.expect("the known device signs in");
}

/// A server that passes a sign-in on cannot use it: it was made for another address.
#[tokio::test]
async fn a_sign_in_for_another_address_is_refused() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let server = reach(listen(&app).await).opened_at("https://elsewhere.example.com");
    let server = server.expect("an address");
    let refused = taskies_client::signin::password(&server, "alice", PASSWORD, None, "test").await;
    let refused = refused.expect_err("refused").to_string();
    assert!(
        refused.contains("https://elsewhere.example.com"),
        "{refused}"
    );
    assert!(refused.contains("AUTH_PUBLIC_URL"), "{refused}");
}

/// After a rotation of the server's OPAQUE setup (rsauth ADR-017), `taskies-mcp login` signs in
/// under the previous setup and moves the record to the current one, so the account still signs
/// in once the previous setup is gone.
#[tokio::test]
async fn login_moves_the_record_after_a_setup_rotation() {
    let fakes = Fakes::new();
    let (old, new) = (generate_setup(), generate_setup());
    let before = opaque_app_on(&fakes, &old, None).await;
    opaque_sign_up(&before, "alice", PASSWORD).await;

    let rotated = opaque_app_on(&fakes, &new, Some(&old)).await;
    let address = listen(&rotated).await;
    let server = reach(address);
    taskies_client::signin::moving(&server, "alice", PASSWORD, None, "test")
        .await
        .expect("signed in under the previous setup");

    let after = opaque_app_on(&fakes, &new, None).await;
    let address = listen(&after).await;
    let server = reach(address);
    let token = taskies_client::signin::moving(&server, "alice", PASSWORD, None, "test")
        .await
        .expect("signed in under the current setup")
        .session
        .token;
    let status = call(
        &after,
        "GET",
        "/api/v1/sync/status",
        Some(token.as_str()),
        None,
    )
    .await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.body);
}

/// A rekey that fails does not undo the sign-in that carried it: the session stays, the record
/// stays under the previous setup, and the next sign-in tries again.
#[tokio::test]
async fn a_failed_rekey_keeps_the_mcp_sign_in() {
    let fakes = Fakes::new();
    let (old, new) = (generate_setup(), generate_setup());
    let before = opaque_app_on(&fakes, &old, None).await;
    opaque_sign_up(&before, "alice", PASSWORD).await;
    let rotated = opaque_app_on(&fakes, &new, Some(&old)).await;
    let failing = Router::new()
        .route(
            "/api/auth/opaque/rekey/start",
            axum::routing::post(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .fallback_service(rotated.clone());
    let address = listen(&failing).await;
    let server = reach(address);

    let token = taskies_client::signin::moving(&server, "alice", PASSWORD, None, "test")
        .await
        .expect("signed in")
        .session
        .token;
    let status = call(
        &rotated,
        "GET",
        "/api/v1/sync/status",
        Some(token.as_str()),
        None,
    )
    .await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.body);

    // The record did not move: the previous setup still answers it, and the next sign-in moves it.
    let address = listen(&rotated).await;
    let server = reach(address);
    taskies_client::signin::moving(&server, "alice", PASSWORD, None, "test")
        .await
        .expect("signed in");
    let after = opaque_app_on(&fakes, &new, None).await;
    let address = listen(&after).await;
    let server = reach(address);
    taskies_client::signin::moving(&server, "alice", PASSWORD, None, "test")
        .await
        .expect("moved at the second sign-in");
}

/// The public address of the MCP server in the HTTP tests.
const URL: &str = "http://localhost:3100";
const REDIRECT: &str = "http://127.0.0.1/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

/// A response with its body as text (the sign-in page is HTML).
struct Page {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    text: String,
}

async fn page(app: &Router, request: axum::http::Request<axum::body::Body>) -> Page {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let response = app.clone().oneshot(request).await.expect("infallible");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    Page {
        status,
        headers,
        text: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

/// Posts `fields` as a form.
async fn form(app: &Router, uri: &str, fields: &[(&str, &str)], origin: Option<&str>) -> Page {
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(fields)
        .finish();
    let mut request =
        axum::http::Request::post(uri).header("content-type", "application/x-www-form-urlencoded");
    if let Some(origin) = origin {
        request = request.header("origin", origin);
    }
    page(app, request.body(body.into()).expect("request")).await
}

/// Registers a client and returns its id.
async fn register(mcp: &Router) -> String {
    let request = json!({ "client_name": "Test Client", "redirect_uris": [REDIRECT] });
    let response = call(mcp, "POST", "/register", None, Some(request)).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    response.body["client_id"]
        .as_str()
        .expect("client id")
        .to_owned()
}

/// The authorization request's fields.
fn authorization(client: &str) -> Vec<(&'static str, String)> {
    vec![
        ("client_id", client.to_owned()),
        ("redirect_uri", REDIRECT.to_owned()),
        ("response_type", "code".to_owned()),
        ("code_challenge", CHALLENGE.to_owned()),
        ("code_challenge_method", "S256".to_owned()),
        ("state", "xyz".to_owned()),
        ("resource", format!("{URL}/mcp")),
    ]
}

/// Signs in on the page with `extra` fields and returns the page's answer.
async fn authorize(mcp: &Router, client: &str, extra: &[(&str, &str)]) -> Page {
    let fields = authorization(client);
    let mut all: Vec<(&str, &str)> = fields
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    all.extend_from_slice(extra);
    form(mcp, "/authorize", &all, Some(URL)).await
}

/// The whole sign-in: the page, then the code exchange. Returns the access and refresh tokens.
async fn connect(mcp: &Router, client: &str, extra: &[(&str, &str)]) -> (String, String) {
    let signed = authorize(mcp, client, extra).await;
    assert_eq!(signed.status, StatusCode::SEE_OTHER, "{}", signed.text);
    let location = signed.headers["location"].to_str().expect("location");
    let location = url::Url::parse(location).expect("url");
    let query: HashMap<String, String> = location.query_pairs().into_owned().collect();
    assert_eq!(query["state"], "xyz");
    assert_eq!(query["iss"], URL);
    let exchange = form(
        mcp,
        "/token",
        &[
            ("grant_type", "authorization_code"),
            ("code", &query["code"]),
            ("client_id", client),
            ("redirect_uri", REDIRECT),
            ("code_verifier", VERIFIER),
        ],
        None,
    )
    .await;
    assert_eq!(exchange.status, StatusCode::OK, "{}", exchange.text);
    let tokens: Value = serde_json::from_str(&exchange.text).expect("json");
    (
        tokens["access_token"].as_str().expect("access").to_owned(),
        tokens["refresh_token"]
            .as_str()
            .expect("refresh")
            .to_owned(),
    )
}

/// Submitting a stale sign-in form cannot open a session or enroll a vault.
#[tokio::test]
async fn the_hosted_connector_rejects_the_retired_form() {
    let app = opaque_app().await;
    let token = opaque_sign_up(&app, "alice", PASSWORD).await;
    let mcp =
        taskies_mcp::http::router(reach(listen(&app).await), URL, Vec::new()).expect("router");
    let client = register(&mcp).await;
    let count = async || {
        let response = call(&app, "GET", "/api/auth/sessions", Some(&token), None).await;
        assert_eq!(response.status, StatusCode::OK);
        response.body.to_string().matches("userAgent").count()
    };
    let before = count().await;
    let refused = authorize(
        &mcp,
        &client,
        &[
            ("username", "alice"),
            ("password", PASSWORD),
            ("secret", "expect encryption"),
        ],
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert!(refused.text.contains("local connector"));
    assert!(!refused.text.contains("expect encryption"));
    assert!(!refused.headers.contains_key("location"));
    assert_eq!(count().await, before);
    let response = call(&app, "GET", "/api/auth/vault", Some(&token), None).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
}

/// The HTTP transport is its own OAuth server: a client registers, a person signs in on its page
/// with their Taskies password, and the tools run on their records through the sync API with the
/// session that sign-in opened, which revoking in Taskies ends.
#[tokio::test]
async fn the_http_transport_signs_people_in_with_oauth() {
    use axum::extract::Request;
    use axum::middleware::map_request;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let opens = Arc::new(AtomicUsize::new(0));
    let observed = opens.clone();
    let app = opaque_app()
        .await
        .layer(map_request(move |request: Request| {
            if request.uri().path() == "/api/auth/vault/open" {
                observed.fetch_add(1, Ordering::Relaxed);
            }
            async move { request }
        }));
    let alice = opaque_sign_up(&app, "alice", PASSWORD).await;
    let bob = opaque_sign_up(&app, "bob", PASSWORD).await;
    let address = listen(&app).await;
    let server = reach(address);
    let mcp = taskies_mcp::http::router(server, URL, vec!["https://allowed.example".to_owned()])
        .expect("router");

    // Without a token: 401 pointing at the metadata, which points at the authorization server.
    let ping = rpc(1, "ping", json!({}));
    let response = call(&mcp, "POST", "/mcp", None, Some(ping.clone())).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    let challenge = response.headers["www-authenticate"]
        .to_str()
        .expect("header");
    assert!(
        challenge.contains(&format!(
            "resource_metadata=\"{URL}/.well-known/oauth-protected-resource/mcp\""
        )),
        "{challenge}"
    );
    let resource = call(
        &mcp,
        "GET",
        "/.well-known/oauth-protected-resource/mcp",
        None,
        None,
    )
    .await;
    assert_eq!(resource.body["resource"], format!("{URL}/mcp"));
    assert_eq!(resource.body["authorization_servers"][0], URL);
    let metadata = call(
        &mcp,
        "GET",
        "/.well-known/oauth-authorization-server",
        None,
        None,
    )
    .await;
    assert_eq!(metadata.body["issuer"], URL);
    assert_eq!(
        metadata.body["code_challenge_methods_supported"],
        json!(["S256"])
    );
    assert_eq!(
        metadata.body["registration_endpoint"],
        format!("{URL}/register")
    );

    let client = register(&mcp).await;

    // The page names the client and where the code goes, and cannot be framed.
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(authorization(&client))
        .finish();
    let shown = page(
        &mcp,
        axum::http::Request::get(format!("/authorize?{query}"))
            .body(axum::body::Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(shown.status, StatusCode::OK);
    assert!(!shown.text.contains("passphrase"));
    assert!(!shown.text.contains("recovery key"));
    assert!(!shown.text.contains(r#"name="secret""#));
    assert!(shown.text.contains("Test Client") && shown.text.contains("127.0.0.1"));
    assert!(
        shown
            .text
            .contains(r#"<meta name="referrer" content="same-origin">"#)
    );
    assert_eq!(shown.headers["x-frame-options"], "DENY");
    assert!(
        shown.headers["content-security-policy"]
            .to_str()
            .expect("policy")
            .contains("frame-ancestors 'none'")
    );

    // A redirect URI the client did not register never gets a code.
    let mut foreign = authorization(&client);
    foreign[1].1 = "https://evil.example/callback".to_owned();
    let fields: Vec<(&str, &str)> = foreign.iter().map(|(n, v)| (*n, v.as_str())).collect();
    let refused = form(&mcp, "/authorize", &fields, Some(URL)).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert!(!refused.headers.contains_key("location"));
    // Nor does any other refused request: errors stay on the page, never an open redirect.
    let mut implicit = authorization(&client);
    implicit[2].1 = "token".to_owned();
    let fields: Vec<(&str, &str)> = implicit.iter().map(|(n, v)| (*n, v.as_str())).collect();
    let refused = form(&mcp, "/authorize", &fields, Some(URL)).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert!(!refused.headers.contains_key("location"));

    // A post from another site, or with the wrong password, signs nobody in.
    let fields = authorization(&client);
    let mut posted: Vec<(&str, &str)> = fields.iter().map(|(n, v)| (*n, v.as_str())).collect();
    posted.extend([("username", "alice"), ("password", PASSWORD)]);
    for origin in ["https://evil.example", "null"] {
        let cross = form(&mcp, "/authorize", &posted, Some(origin)).await;
        assert_eq!(cross.status, StatusCode::FORBIDDEN);
    }
    let wrong = authorize(
        &mcp,
        &client,
        &[
            ("username", "alice"),
            ("password", "not the password at all"),
        ],
    )
    .await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert!(
        wrong.text.contains("Wrong username or password"),
        "{}",
        wrong.text
    );

    let (access, refresh) = connect(
        &mcp,
        &client,
        &[("username", "alice"), ("password", PASSWORD)],
    )
    .await;

    // The session shows in the account's session list under the client's name.
    let sessions = call(&app, "GET", "/api/auth/sessions", Some(&alice), None).await;
    assert!(
        sessions
            .body
            .to_string()
            .contains("taskies-mcp (Test Client)"),
        "{}",
        sessions.body
    );

    let params = json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } });
    let response = call(
        &mcp,
        "POST",
        "/mcp",
        Some(&access),
        Some(rpc(1, "initialize", params)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["result"]["protocolVersion"], "2025-06-18");

    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(note)).await;
    assert_eq!(response.status, StatusCode::ACCEPTED);

    let list = rpc(2, "tools/list", json!({}));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(list.clone())).await;
    assert!(response.body.to_string().contains("add_task"));

    // Only tool calls open the account. Each one needs a fresh handover.
    assert_eq!(opens.load(Ordering::Relaxed), 0);
    let project = tool(97, "add_project", json!({ "name": "Garden" }));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(project)).await;
    assert_eq!(
        response.body["result"]["isError"], false,
        "{}",
        response.body
    );
    let add = tool(3, "add_task", json!({ "text": "Water the plants #Garden" }));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(add.clone())).await;
    assert_eq!(
        response.body["result"]["isError"], false,
        "{}",
        response.body
    );
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&alice), Some(json!({}))).await;
    assert_eq!(opens.load(Ordering::Relaxed), 2);
    assert!(!pulled.body.to_string().contains("Water the plants"));
    assert_eq!(pulled.body["pull"].as_array().expect("pull").len(), 2);
    assert!(parse_shared(&pulled.body["pull"][0]["data"]).is_ok());
    let search = tool(4, "search_tasks", json!({ "text": "plants" }));
    let found = call(&mcp, "POST", "/mcp", Some(&access), Some(search.clone())).await;
    assert!(found.body.to_string().contains("Water the plants"));
    assert_eq!(opens.load(Ordering::Relaxed), 3);

    // Each connection sees its own account only; a read-only one cannot write.
    let (bobs, _) = connect(
        &mcp,
        &client,
        &[
            ("username", "bob"),
            ("password", PASSWORD),
            ("read_only", "on"),
        ],
    )
    .await;
    let theirs = call(&mcp, "POST", "/mcp", Some(&bobs), Some(search.clone())).await;
    assert_eq!(theirs.body["result"]["isError"], false, "{}", theirs.body);
    assert!(!theirs.body.to_string().contains("Water the plants"));
    let listed = call(&mcp, "POST", "/mcp", Some(&bobs), Some(list)).await;
    assert!(!listed.body.to_string().contains("add_task"));
    let refused = call(&mcp, "POST", "/mcp", Some(&bobs), Some(add.clone())).await;
    assert!(
        text(&refused.body).contains("read-only"),
        "{}",
        refused.body
    );
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&bob), Some(json!({}))).await;
    assert!(!pulled.body.to_string().contains("Water the plants"));

    // A refresh rotates the tokens; the old refresh token is spent.
    let refreshed = form(
        &mcp,
        "/token",
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &refresh),
            ("client_id", &client),
        ],
        None,
    )
    .await;
    assert_eq!(refreshed.status, StatusCode::OK, "{}", refreshed.text);
    let tokens: Value = serde_json::from_str(&refreshed.text).expect("json");
    let access = tokens["access_token"].as_str().expect("access").to_owned();
    let again = form(
        &mcp,
        "/token",
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &refresh),
            ("client_id", &client),
        ],
        None,
    )
    .await;
    assert_eq!(again.status, StatusCode::BAD_REQUEST);
    let ended = call(&mcp, "POST", "/mcp", Some(&access), Some(ping.clone())).await;
    assert_eq!(ended.status, StatusCode::UNAUTHORIZED);

    let (access, _) = connect(
        &mcp,
        &client,
        &[("username", "alice"), ("password", PASSWORD)],
    )
    .await;
    // A batch answers each message; an empty one is refused.
    let batch = json!([rpc(5, "ping", json!({})), search.clone()]);
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(batch)).await;
    assert_eq!(response.body.as_array().map(Vec::len), Some(2));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(json!([]))).await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);

    // An unknown protocol version, another method, and a foreign web page are refused.
    let request = axum::http::Request::post("/mcp")
        .header("authorization", format!("Bearer {access}"))
        .header("content-type", "application/json")
        .header("mcp-protocol-version", "1999-01-01")
        .body(axum::body::Body::from(ping.to_string()))
        .expect("request");
    let response = crate::helpers::testing::send(mcp.clone(), request).await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    let response = call(&mcp, "GET", "/mcp", Some(&access), None).await;
    assert_eq!(response.status, StatusCode::METHOD_NOT_ALLOWED);
    for (origin, status) in [
        ("https://evil.example", StatusCode::FORBIDDEN),
        ("https://allowed.example", StatusCode::OK),
    ] {
        let request = axum::http::Request::post("/mcp")
            .header("authorization", format!("Bearer {access}"))
            .header("content-type", "application/json")
            .header("origin", origin)
            .body(axum::body::Body::from(ping.to_string()))
            .expect("request");
        let response = crate::helpers::testing::send(mcp.clone(), request).await;
        assert_eq!(response.status, status, "{origin}");
    }

    // Revoking the session in Taskies ends the connection at the next tool call, warm cache or not.
    let response = call(
        &app,
        "POST",
        "/api/auth/sessions/revoke-others",
        Some(&alice),
        None,
    )
    .await;
    assert!(response.status.is_success(), "{}", response.body);
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(search.clone())).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(ping)).await;
    assert_eq!(
        response.status,
        StatusCode::UNAUTHORIZED,
        "the grant is gone"
    );
}

/// Gives `token`'s account a vault with a recovery key slot, and a password slot when an export
/// key is given. The account has no server slot.
async fn vault_with(app: &Router, token: &str, export_key: Option<&[u8]>) {
    // Fresh bytes per vault (two accounts never share a key), counted from a random seed.
    let seed = *uuid::Uuid::new_v4().as_bytes();
    let mut counter = 0u8;
    let mut source = |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(1);
            *byte = seed[usize::from(counter % 16)] ^ counter;
        }
    };
    let keys = Keys::generate(&mut source);
    let recovery = RecoveryKey::generate(&mut source);
    let id = new_id(&mut source);
    let mut slots = vec![
        keys.recovery(&mut source, &id, "Recovery key", &recovery)
            .expect("slot"),
    ];
    if let Some(export_key) = export_key {
        let id = new_id(&mut source);
        slots.push(
            keys.password(&mut source, &id, "Password", export_key)
                .expect("slot"),
        );
    }
    let identity = crate::helpers::testing::vault_identity(app, token, &mut source).await;
    let next = call(app, "GET", "/api/auth/vault/next", Some(token), None).await;
    let epoch = next.body["data"]["epoch"].as_i64().expect("epoch");
    let vault = keys
        .create(&mut source, &identity, slots, None, epoch)
        .expect("vault");
    let vault = serde_json::to_value(vault).expect("json");
    let response = call(app, "POST", "/api/auth/vault", Some(token), Some(vault)).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
}

fn local_only(page: &Page) {
    assert_eq!(page.status, StatusCode::FORBIDDEN, "{}", page.text);
    assert!(page.text.contains("Only My Devices"));
    assert!(page.text.contains("taskies-mcp") && page.text.contains("stdio"));
    assert!(!page.text.contains("<form"));
    assert!(!page.headers.contains_key("location"));
    assert!(!page.headers.contains_key("set-cookie"));
}

/// Even a matching OPAQUE password slot cannot grant the hosted connector access.
#[tokio::test]
async fn hosted_sign_in_refuses_device_only_accounts_with_or_without_a_password_slot() {
    let app = opaque_app().await;
    let server = reach(listen(&app).await);
    let mcp = taskies_mcp::http::router(server.clone(), URL, Vec::new()).expect("router");
    let client = register(&mcp).await;
    for username in ["withslot", "noslot"] {
        let token = opaque_sign_up(&app, username, PASSWORD).await;
        let signed = taskies_client::signin::password(&server, username, PASSWORD, None, "test")
            .await
            .expect("signed in");
        let slot = (username == "withslot").then_some(signed.export_key.as_slice());
        vault_with(&app, &token, slot).await;
        let sessions = async || {
            let list = call(&app, "GET", "/api/auth/sessions", Some(&token), None).await;
            assert_eq!(list.status, StatusCode::OK, "{}", list.body);
            list.body.to_string().matches("userAgent").count()
        };
        let before = sessions().await;
        let refused = authorize(
            &mcp,
            &client,
            &[("username", username), ("password", PASSWORD)],
        )
        .await;
        local_only(&refused);
        assert_eq!(sessions().await, before);
        let header = sync::vault(&server, &token)
            .await
            .expect("read vault")
            .expect("header");
        assert_eq!(header.access(), rsauth::vault::Access::EndToEnd);
        assert_eq!(header.password().is_some(), slot.is_some());
    }
}

/// A server-openable account can use the tools. Every write reaches the API sealed.
#[tokio::test]
async fn the_http_transport_serves_encrypted_accounts() {
    let app = opaque_app().await;
    let carol = opaque_sign_up(&app, "carol", PASSWORD).await;
    let address = listen(&app).await;
    let server = reach(address);
    let mcp = taskies_mcp::http::router(reach(address), URL, Vec::new()).expect("router");
    let client = register(&mcp).await;

    // A first sign-in enrolls the account with a server slot.
    let (access, _) = connect(
        &mcp,
        &client,
        &[("username", "carol"), ("password", PASSWORD)],
    )
    .await;
    let project = tool(97, "add_project", json!({ "name": "Documents" }));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(project)).await;
    assert_eq!(
        response.body["result"]["isError"], false,
        "{}",
        response.body
    );
    let add = tool(
        1,
        "add_task",
        json!({ "text": "Renew the passport #Documents" }),
    );
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(add)).await;
    assert_eq!(
        response.body["result"]["isError"], false,
        "{}",
        response.body
    );
    let search = tool(2, "search_tasks", json!({ "text": "passport" }));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(search.clone())).await;
    assert!(
        text(&response.body).contains("Renew the passport"),
        "{}",
        response.body
    );
    // Every kind of record the tools write stays sealed on the server.
    let task = response.body["result"]["structuredContent"]["tasks"][0]["id"]
        .as_str()
        .expect("task id")
        .to_owned();
    let mut step = 10;
    let mut run = async |name: &str, arguments: Value| {
        step += 1;
        let response = call(
            &mcp,
            "POST",
            "/mcp",
            Some(&access),
            Some(tool(step, name, arguments)),
        )
        .await;
        assert_eq!(
            response.body["result"]["isError"], false,
            "{name}: {}",
            response.body
        );
        response.body["result"]["structuredContent"].clone()
    };
    let project = run("add_project", json!({ "name": "Travel" })).await["project"]["id"].clone();
    run(
        "add_section",
        json!({ "projectId": project, "name": "Papers" }),
    )
    .await;
    run("add_label", json!({ "name": "abroad" })).await;
    run("add_filter", json!({ "name": "Trips", "query": "#Travel" })).await;
    run(
        "update_tasks",
        json!({ "ids": [task], "projectId": project, "labels": ["abroad"] }),
    )
    .await;
    run("start_timer", json!({ "taskId": task })).await;
    run(
        "add_time_entry",
        json!({ "taskId": task, "start": "2026-12-01T09:00", "minutes": 20 }),
    )
    .await;
    let entries = run("list_time_entries", json!({ "taskId": task })).await;
    assert_eq!(entries["entries"].as_array().expect("entries").len(), 2);
    let read = call(
        &mcp,
        "POST",
        "/mcp",
        Some(&access),
        Some(rpc(
            40,
            "resources/read",
            json!({ "uri": "taskies://upcoming" }),
        )),
    )
    .await;
    assert_eq!(
        read.body["result"]["contents"][0]["uri"], "taskies://upcoming",
        "{}",
        read.body
    );

    let pulled = call(&app, "POST", "/api/v1/sync", Some(&carol), Some(json!({}))).await;
    let records = pulled.body["pull"].as_array().expect("pull");
    for kind in [
        "projects",
        "sections",
        "labels",
        "filters",
        "tasks",
        "timeEntries",
    ] {
        assert!(
            records.iter().any(|record| record["kind"] == kind),
            "{kind}: {}",
            pulled.body
        );
    }
    assert!(!records.is_empty());
    assert!(
        records
            .iter()
            .all(|record| is_sealed_record(&record["data"])),
        "{}",
        pulled.body
    );
    assert!(!pulled.body.to_string().contains("passport"));
    assert!(!pulled.body.to_string().contains("Travel"));

    // Starting over ends the connection. A tool cannot create a new vault.
    let erin = opaque_sign_up(&app, "erin", PASSWORD).await;
    let (access, _) = connect(
        &mcp,
        &client,
        &[("username", "erin"), ("password", PASSWORD)],
    )
    .await;
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(search.clone())).await;
    assert_eq!(response.status, StatusCode::OK);
    let (_, refresh) = connect(
        &mcp,
        &client,
        &[("username", "erin"), ("password", PASSWORD)],
    )
    .await;
    let header = sync::vault(&server, &erin)
        .await
        .expect("vault")
        .expect("header");
    let ended = call(
        &app,
        "POST",
        "/api/auth/vault/start-over",
        Some(&erin),
        Some(json!({"kid": header.kid})),
    )
    .await;
    assert_eq!(ended.status, StatusCode::NO_CONTENT, "{}", ended.body);
    let refreshed = form(
        &mcp,
        "/token",
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &refresh),
            ("client_id", &client),
        ],
        None,
    )
    .await;
    assert_eq!(refreshed.status, StatusCode::BAD_REQUEST);
    assert!(refreshed.text.contains("invalid_grant"));
    let response = call(&mcp, "POST", "/mcp", Some(&access), Some(search)).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert!(
        sync::vault(&server, &erin)
            .await
            .expect("read vault")
            .is_none()
    );
}

/// An OpenID Connect provider on a local socket: its discovery document, and a token endpoint that
/// trades any code but `bad` (with the PKCE verifier) for the ID token `jwt.<code>`. Returns its
/// issuer.
async fn provider() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let issuer = format!("http://{}", listener.local_addr().expect("address"));
    let router = provider_router(&issuer, format!("{URL}/callback"));
    tokio::spawn(async move { axum::serve(listener, router).await });
    issuer
}

fn provider_router(issuer: &str, callback: String) -> Router {
    use axum::extract::Form;
    use axum::routing::{get, post};
    use axum::{Json, response::IntoResponse};

    let document = json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorization"),
        "token_endpoint": format!("{issuer}/token"),
        "authorization_response_iss_parameter_supported": true,
    });
    let token = move |Form(form): Form<HashMap<String, String>>| {
        let callback = callback.clone();
        async move {
            let good = form["code"] != "bad"
                && form["client_id"] == "taskies"
                && form["redirect_uri"] == callback
                && form["code_verifier"].len() == 43;
            if good {
                Json(json!({ "access_token": "unused", "id_token": format!("jwt.{}", form["code"]) }))
                .into_response()
            } else {
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant" })),
                )
                    .into_response()
            }
        }
    };
    Router::new()
        .route(
            "/.well-known/openid-configuration",
            get(async || Json(document)),
        )
        .route("/token", post(token))
}

/// Lets the API accept the ID token `jwt.<nonce>` of Jane at `issuer`, once.
fn accept(fakes: &Fakes, issuer: &str, nonce: &str) {
    let mut identity = FakeVerifier::openid("sub-jane", Some("jane"), Some("Jane"), nonce);
    issuer.clone_into(&mut identity.key.tenant);
    fakes.oidc.accept(format!("jwt.{nonce}"), identity);
}

/// The browser's cookie from a page that set one.
fn cookie(page: &Page) -> String {
    let set = page.headers["set-cookie"].to_str().expect("cookie");
    assert!(set.contains("HttpOnly") && set.contains("SameSite=Lax"));
    set.split(';').next().expect("pair").to_owned()
}

/// Presses "Sign in with Authelia" and returns the browser's cookie and the query sent to the
/// provider.
async fn leave(mcp: &Router, client: &str) -> (String, HashMap<String, String>) {
    let sent = authorize(mcp, client, &[("method", "provider"), ("read_only", "on")]).await;
    assert_eq!(sent.status, StatusCode::SEE_OTHER, "{}", sent.text);
    let location = sent.headers["location"].to_str().expect("location");
    let location = url::Url::parse(location).expect("url");
    assert_eq!(location.path(), "/authorization");
    (cookie(&sent), location.query_pairs().into_owned().collect())
}

/// The provider's redirect back, in the browser that holds `cookie`.
async fn back(mcp: &Router, cookie: Option<&str>, query: &[(&str, &str)]) -> Page {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(query)
        .finish();
    let mut request = axum::http::Request::get(format!("/callback?{query}"));
    if let Some(cookie) = cookie {
        request = request.header("cookie", format!("other=1; {cookie}"));
    }
    page(
        mcp,
        request.body(axum::body::Body::empty()).expect("request"),
    )
    .await
}

/// Exchanges the code of a finished sign-in and returns the access token.
async fn exchange(mcp: &Router, client: &str, signed: &Page) -> String {
    assert_eq!(signed.status, StatusCode::SEE_OTHER, "{}", signed.text);
    let location = signed.headers["location"].to_str().expect("location");
    let location = url::Url::parse(location).expect("url");
    let query: HashMap<String, String> = location.query_pairs().into_owned().collect();
    assert_eq!(query["state"], "xyz");
    let fields = [
        ("grant_type", "authorization_code"),
        ("code", &query["code"]),
        ("client_id", client),
        ("redirect_uri", REDIRECT),
        ("code_verifier", VERIFIER),
    ];
    let tokens = form(mcp, "/token", &fields, None).await;
    assert_eq!(tokens.status, StatusCode::OK, "{}", tokens.text);
    let tokens: Value = serde_json::from_str(&tokens.text).expect("json");
    tokens["access_token"].as_str().expect("access").to_owned()
}

/// Signing in at the API's OpenID Connect provider: the answer counts only in the browser that
/// started it and only with its `state` and issuer. Only server-openable accounts connect.
#[tokio::test]
async fn the_http_transport_signs_people_in_at_the_provider() {
    let issuer = provider().await;
    let (app, fakes) = signin_app_at(&issuer, NewAccounts::Active).await;
    sign_up(&app, "admin").await;
    let address = listen(&app).await;
    let server = reach(address);
    let mcp = taskies_mcp::http::router(server, URL, Vec::new()).expect("router");
    let client = register(&mcp).await;
    let shown = authorize(&mcp, &client, &[]).await;
    assert!(
        shown.text.contains("Sign in with Authelia"),
        "{}",
        shown.text
    );

    // Another browser (no cookie), a wrong state, a wrong or missing issuer, a refusal at the
    // provider, and a code it does not redeem all sign nobody in.
    let (jar, sent) = leave(&mcp, &client).await;
    assert_eq!(sent["client_id"], "taskies");
    assert_eq!(sent["redirect_uri"], format!("{URL}/callback"));
    assert_eq!(sent["code_challenge_method"], "S256");
    accept(&fakes, &issuer, &sent["nonce"]);
    let good = [
        ("code", sent["nonce"].as_str()),
        ("state", &sent["state"]),
        ("iss", &issuer),
    ];
    let refused = back(&mcp, None, &good).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert!(!refused.headers.contains_key("location"));
    let wrong = [
        ("code", sent["nonce"].as_str()),
        ("state", "wrong"),
        ("iss", &issuer),
    ];
    assert_eq!(
        back(&mcp, Some(&jar), &wrong).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        back(&mcp, Some(&jar), &good).await.status,
        StatusCode::BAD_REQUEST,
        "a sign-in is good for one answer"
    );
    let elsewhere = "https://evil.example";
    for (code, issued, error) in [
        (None, None, None),
        (None, Some(elsewhere), None),
        (None, Some(issuer.as_str()), Some("access_denied")),
        (Some("bad"), Some(issuer.as_str()), None),
    ] {
        let (jar, sent) = leave(&mcp, &client).await;
        accept(&fakes, &issuer, &sent["nonce"]);
        let mut answer = vec![
            ("code", code.unwrap_or(&sent["nonce"])),
            ("state", &sent["state"]),
        ];
        answer.extend(issued.map(|issuer| ("iss", issuer)));
        answer.extend(error.map(|error| ("error", error)));
        let refused = back(&mcp, Some(&jar), &answer).await;
        assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{answer:?}");
        assert!(!refused.headers.contains_key("location"));
    }

    // The right answer connects, read only as chosen before leaving.
    let (jar, sent) = leave(&mcp, &client).await;
    accept(&fakes, &issuer, &sent["nonce"]);
    let answer = [
        ("code", sent["nonce"].as_str()),
        ("state", &sent["state"]),
        ("iss", &issuer),
    ];
    let signed = back(&mcp, Some(&jar), &answer).await;
    let access = exchange(&mcp, &client, &signed).await;
    let list = rpc(1, "tools/list", json!({}));
    let tools = call(&mcp, "POST", "/mcp", Some(&access), Some(list)).await;
    assert!(!tools.body.to_string().contains("add_task"));
    let search = tool(2, "search_tasks", json!({}));
    let found = call(&mcp, "POST", "/mcp", Some(&access), Some(search.clone())).await;
    assert_eq!(found.body["result"]["isError"], false, "{}", found.body);

    // After a reset Jane uses a device-only vault. The hosted connector must refuse it.
    let bound = bind_to_server(PUBLIC_URL, "nonce-app").expect("valid server origin");
    accept(&fakes, &issuer, &bound);
    let body = json!({ "idToken": format!("jwt.{bound}"), "nonce": "nonce-app" });
    let jane = call(&app, "POST", "/api/auth/oidc/session", None, Some(body)).await;
    let jane = jane.body["data"]["token"].as_str().expect("token");
    let vault = call(&app, "GET", "/api/auth/vault", Some(jane), None).await;
    let ended = call(
        &app,
        "POST",
        "/api/auth/vault/start-over",
        Some(jane),
        Some(json!({"kid": vault.body["data"]["kid"]})),
    )
    .await;
    assert_eq!(ended.status, StatusCode::NO_CONTENT, "{}", ended.body);
    vault_with(&app, jane, None).await;
    let sessions = async || {
        let list = call(&app, "GET", "/api/auth/sessions", Some(jane), None).await;
        assert_eq!(list.status, StatusCode::OK, "{}", list.body);
        list.body.to_string().matches("userAgent").count()
    };
    let before = sessions().await;
    let (jar, sent) = leave(&mcp, &client).await;
    accept(&fakes, &issuer, &sent["nonce"]);
    let answer = [
        ("code", sent["nonce"].as_str()),
        ("state", &sent["state"]),
        ("iss", &issuer),
    ];
    let refused = back(&mcp, Some(&jar), &answer).await;
    local_only(&refused);
    assert_eq!(
        back(&mcp, Some(&jar), &answer).await.status,
        StatusCode::BAD_REQUEST
    );
    for origin in [URL, "https://evil.example", "null"] {
        let removed = form(&mcp, "/unlock", &[], Some(origin)).await;
        assert_eq!(removed.status, StatusCode::NOT_FOUND);
    }
    assert_eq!(sessions().await, before);
    let ended = call(&mcp, "POST", "/mcp", Some(&access), Some(search)).await;
    assert_eq!(ended.status, StatusCode::UNAUTHORIZED);
}

/// A first sign-in at the provider that waits for approval does not connect anything.
#[tokio::test]
async fn an_account_that_waits_for_approval_does_not_connect() {
    let issuer = provider().await;
    let (app, fakes) = signin_app_at(&issuer, NewAccounts::Pending).await;
    sign_up(&app, "admin").await;
    let address = listen(&app).await;
    let server = reach(address);
    let mcp = taskies_mcp::http::router(server, URL, Vec::new()).expect("router");
    let client = register(&mcp).await;
    let (jar, sent) = leave(&mcp, &client).await;
    accept(&fakes, &issuer, &sent["nonce"]);
    let answer = [
        ("code", sent["nonce"].as_str()),
        ("state", &sent["state"]),
        ("iss", &issuer),
    ];
    let refused = back(&mcp, Some(&jar), &answer).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    assert!(refused.text.contains("approval"), "{}", refused.text);
}

/// Chromium supplies the form's Origin itself. Jane gets local connector guidance.
/// A second account can sign in and return an authorization code to the loopback client.
#[tokio::test]
#[ignore = "requires Node 22+ and Chrome, run separately in CI"]
async fn hosted_mcp_chromium() {
    use std::process::Command;
    use std::sync::Arc;

    use axum::extract::Query;
    use axum::middleware::map_response;
    use axum::response::{Redirect, Response};
    use axum::routing::get;
    use tokio::net::TcpListener;

    let hosted = TcpListener::bind("127.0.0.1:0").await.expect("hosted");
    let base = format!("http://{}", hosted.local_addr().expect("address"));
    let provider = TcpListener::bind("127.0.0.1:0").await.expect("issuer");
    let issuer = format!("http://{}", provider.local_addr().expect("address"));
    let (app, fakes) = signin_app_at(&issuer, NewAccounts::Active).await;
    sign_up(&app, "admin").await;
    let bound = bind_to_server(PUBLIC_URL, "nonce-app").expect("valid server origin");
    accept(&fakes, &issuer, &bound);
    let body = json!({ "idToken": format!("jwt.{bound}"), "nonce": "nonce-app" });
    let jane = call(&app, "POST", "/api/auth/oidc/session", None, Some(body)).await;
    let jane = jane.body["data"]["token"].as_str().expect("token");
    vault_with(&app, jane, None).await;

    let callback = format!("{base}/callback");
    let idp = provider_router(&issuer, callback.clone());
    let fakes = Arc::new(fakes);
    let first = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let login = move |Query(query): Query<HashMap<String, String>>| {
        let nonce = &query["nonce"];
        if first.swap(false, std::sync::atomic::Ordering::Relaxed) {
            accept(&fakes, &issuer, nonce);
        } else {
            let mut identity = FakeVerifier::openid("sub-sam", Some("sam"), Some("Sam"), nonce);
            issuer.clone_into(&mut identity.key.tenant);
            fakes.oidc.accept(format!("jwt.{nonce}"), identity);
        }
        let mut back = url::Url::parse(&callback).expect("callback");
        back.query_pairs_mut()
            .append_pair("state", &query["state"])
            .append_pair("code", &query["nonce"])
            .append_pair("iss", &issuer);
        async move { Redirect::to(back.as_str()) }
    };
    let idp = idp.route("/authorization", get(login));
    tokio::spawn(async move { axum::serve(provider, idp).await });

    // A site-wide proxy header must not replace the page's same-origin policy.
    let mcp = taskies_mcp::http::router(reach(listen(&app).await), &base, Vec::new())
        .expect("router")
        .layer(map_response(async |mut response: Response| {
            response
                .headers_mut()
                .insert("referrer-policy", "no-referrer".parse().expect("policy"));
            response
        }));
    tokio::spawn(async move { axum::serve(hosted, mcp).await });
    let status = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/support/mcp-browser.mjs"
            ))
            .arg(base)
            .status()
    })
    .await
    .expect("browser task")
    .expect("Node 22 or newer");
    assert!(status.success(), "browser sign-in failed");
}

#[tokio::test]
async fn hosted_search_checks_a_query_before_answering_and_keeps_the_session() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let server = reach(listen(&app).await);
    let mcp = taskies_mcp::http::router(server, URL, vec![]).expect("router");
    let client = register(&mcp).await;
    let (access, _) = connect(
        &mcp,
        &client,
        &[("username", "alice"), ("password", PASSWORD)],
    )
    .await;

    let nested = format!("{}today{}", "(".repeat(33), ")".repeat(33));
    for (id, query, expected_error) in [(1, nested.as_str(), true), (2, "today | overdue", false)] {
        let request = tool(id, "search_tasks", json!({ "query": query }));
        let response = call(&mcp, "POST", "/mcp", Some(&access), Some(request)).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        assert_eq!(
            response.body["result"]["isError"], expected_error,
            "{}",
            response.body
        );
        if expected_error {
            assert!(text(&response.body).contains("nested groups"));
        }
    }
}

/// Run a smaller fixture in CI. See docs/mcp.md for a larger individual measurement.
/// RSS includes the in-process API, its encrypted fixture and the HTTP connector.
#[tokio::test]
async fn hosted_account_opening_cost() {
    use std::io::Write;
    use std::time::Instant;

    const BATCH: usize = taskies_client::records::BATCH;

    fn memory(field: &str) -> Option<usize> {
        std::fs::read_to_string("/proc/self/status")
            .ok()?
            .lines()
            .find_map(|line| line.strip_prefix(field))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()
    }

    let app = opaque_app().await;
    let token = opaque_sign_up(&app, "alice", PASSWORD).await;
    let server = reach(listen(&app).await);
    let mcp = taskies_mcp::http::router(server.clone(), URL, vec![]).expect("router");
    let client = register(&mcp).await;
    let (access, _) = connect(
        &mcp,
        &client,
        &[("username", "alice"), ("password", PASSWORD)],
    )
    .await;
    let (keys, memory_state) = sync::follow(&server, &token, None, &Memory::default())
        .await
        .expect("open");
    let cache = sync::sealed(&server, &token, keys, &memory_state)
        .await
        .expect("cache");
    let measure = std::env::var_os("TASKIES_MCP_MEASURE").is_some();
    let records = if measure { 10_000 } else { 1_000 };
    for offset in (0..records).step_by(BATCH) {
        let changes: Vec<_> = (offset..offset + BATCH).map(|index| {
            let id = format!("task-{index}");
            let title = format!("Appointment {index}");
            taskies_tools::Put {
                kind: "tasks".into(),
                data: Some(json!({"id":id,"projectId":"inbox","title":title,"createdAt":1,"updatedAt":1})),
                id,
                updated_at: 1,
            }
        }).collect();
        let push = cache
            .changes(&changes, &mut |bytes: &mut [u8]| server.fill(bytes))
            .expect("seal");
        let synced = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(&token),
            Some(json!({"push":push})),
        )
        .await;
        assert_eq!(
            synced.body["accepted"].as_array().map(Vec::len),
            Some(BATCH)
        );
    }
    drop(cache);
    let last = format!("Appointment {}", records - 1);
    let search = tool(1, "search_tasks", json!({"text":last}));
    let before = memory("VmRSS:");
    let start = Instant::now();
    let result = call(&mcp, "POST", "/mcp", Some(&access), Some(search)).await;
    let elapsed = start.elapsed();
    let peak = memory("VmHWM:");
    assert!(text(&result.body).contains(&last), "{}", result.body);
    if measure {
        writeln!(
            std::io::stdout(),
            "{records} tasks, elapsed {elapsed:?}, RSS before {before:?} KiB, process peak {peak:?} KiB"
        )
        .expect("report");
    }
}
