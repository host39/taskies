//! The MCP app (`apps/mcp`, `docs/mcp.md`) against the real routes over a socket. The API has
//! no MCP endpoint of its own: both transports of `taskies-mcp` are sync clients of
//! `POST /api/v1/sync`, and these tests check that from the outside.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;

use axum::Router;
use axum::http::StatusCode;
use rsauth::opaque::generate_setup;
use rsauth::testing::Fakes;
use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
use serde_json::{Value, json};
use taskies_mcp::client::Server;
use taskies_mcp::{Bridge, Profile, Store};

use crate::helpers::testing::{
    PASSWORD, app, call, opaque_app, opaque_app_on, opaque_sign_up, sign_up,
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

/// Serves `app` on a local socket and returns its address.
async fn listen(app: &Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("address");
    let served = app
        .clone()
        .into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, served).await });
    address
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
    let vault = serde_json::to_value(keys.create(vec![slot], 1).expect("vault")).expect("json");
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

/// The stdio bridge runs the tools on the device for an account with a vault, and the server
/// only ever holds ciphertext; a plain account is served the same way, in the clear.
#[tokio::test]
async fn the_bridge_serves_encrypted_and_plain_accounts() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let keys = encrypt(&app, &token).await;
    let address = listen(&app).await;
    let folder = folder("bridge");
    let path = folder.join("default.json");
    let profile = Profile {
        server: format!("http://{address}/"),
        token: token.clone(),
        keys: Some(keys.export().to_string()),
        kid: Some(taskies_mcp::vault::kid(&keys)),
        epoch: 1,
    };
    Store::File(path.clone()).save(&profile).expect("profile");

    let add = tool(1, "add_task", json!({ "text": "Buy oat milk" }));
    let mut bridge = Bridge::new(Store::File(path.clone()));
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
        records.iter().all(|record| record["data"]["e2ee"] == 1),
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
    locked.kid = None;
    Store::File(path.clone()).save(&locked).expect("profile");
    let answer = Bridge::new(Store::File(path.clone()))
        .line(&add.to_string())
        .await
        .expect("answer");
    assert_eq!(answer["result"]["isError"], true);
    assert!(text(&answer).contains("locked"));

    // An account without a vault runs on the device too, on its records in the clear...
    let bob = sign_up(&app, "bob").await;
    let mut plain = profile.clone();
    plain.token = bob.clone();
    plain.keys = None;
    plain.kid = None;
    Store::File(path.clone()).save(&plain).expect("profile");
    let mut bridge = Bridge::new(Store::File(path.clone()));
    let answer = bridge.line(&add.to_string()).await.expect("answer");
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let answer = bridge.line(&search.to_string()).await.expect("answer");
    assert!(text(&answer).contains("Buy oat milk"), "{answer}");
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&bob), Some(json!({}))).await;
    assert!(pulled.body.to_string().contains("oat milk"));

    // ...but a device that holds a key refuses a server that says there is no vault.
    plain.keys = profile.keys.clone();
    plain.kid = profile.kid.clone();
    Store::File(path.clone()).save(&plain).expect("profile");
    let answer = Bridge::new(Store::File(path.clone()))
        .line(&add.to_string())
        .await
        .expect("answer");
    assert_eq!(answer["result"]["isError"], true);
    assert!(text(&answer).contains("turned off"), "{answer}");
    let _ = std::fs::remove_dir_all(folder);
}

/// Drops the fields that differ between two runs of one script (ids and times), so the answers
/// of a plain and an encrypted account can be compared.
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

/// One script of every tool, run through the bridge on a plain and on an encrypted account:
/// the answers match, and the encrypted account's records on the server stay envelopes.
#[tokio::test]
async fn every_tool_answers_alike_with_and_without_encryption() {
    let app = app().await;
    let plain = sign_up(&app, "plain").await;
    let sealed = sign_up(&app, "sealed").await;
    let keys = encrypt(&app, &sealed).await;
    let address = listen(&app).await;
    let folder = folder("alike");
    let mut bridges = Vec::new();
    for (name, token, keys) in [("plain", &plain, None), ("sealed", &sealed, Some(&keys))] {
        let path = folder.join(format!("{name}.json"));
        let profile = Profile {
            server: format!("http://{address}/"),
            token: token.clone(),
            keys: keys.map(|keys| keys.export().to_string()),
            kid: keys.map(taskies_mcp::vault::kid),
            epoch: 1,
        };
        Store::File(path.clone()).save(&profile).expect("profile");
        bridges.push(Bridge::new(Store::File(path)));
    }

    // Steps name the task they act on by its title; its id differs between the accounts.
    let steps: Vec<(&str, Value, Option<&str>)> = vec![
        ("add_task", json!({ "text": "Buy oat milk" }), None),
        ("add_task", json!({ "text": "Call the plumber" }), None),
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
            .all(|record| record["data"].is_null() || record["data"]["e2ee"] == 1)
    );
    assert!(!pulled.body.to_string().contains("plumber"));
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&plain), Some(json!({}))).await;
    assert!(pulled.body.to_string().contains("plumber"));
    let _ = std::fs::remove_dir_all(folder);
}

/// `taskies-mcp login` signs in with a password over OPAQUE: the right password gets a session,
/// a wrong one or an unknown user is refused on the device, and nothing sends the password.
#[tokio::test]
async fn login_signs_in_over_opaque() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let address = listen(&app).await;
    let server = Server::new(&format!("http://{address}/")).expect("server");

    let token = taskies_mcp::commands::sign_in(&server, "alice", PASSWORD)
        .await
        .expect("signed in");
    let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.body);

    for (username, password) in [("alice", "not the password at all"), ("nobody", PASSWORD)] {
        let refused = taskies_mcp::commands::sign_in(&server, username, password).await;
        assert!(
            matches!(&refused, Err(taskies_mcp::BridgeError::Usage(message)) if message.contains("Wrong username or password")),
            "{username}"
        );
    }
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
    let server = Server::new(&format!("http://{address}/")).expect("server");
    taskies_mcp::commands::sign_in(&server, "alice", PASSWORD)
        .await
        .expect("signed in under the previous setup");

    let after = opaque_app_on(&fakes, &new, None).await;
    let address = listen(&after).await;
    let server = Server::new(&format!("http://{address}/")).expect("server");
    let token = taskies_mcp::commands::sign_in(&server, "alice", PASSWORD)
        .await
        .expect("signed in under the current setup");
    let status = call(&after, "GET", "/api/v1/sync/status", Some(&token), None).await;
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
    let server = Server::new(&format!("http://{address}/")).expect("server");

    let token = taskies_mcp::commands::sign_in(&server, "alice", PASSWORD)
        .await
        .expect("signed in");
    let status = call(&rotated, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.body);

    // The record did not move: the previous setup still answers it, and the next sign-in moves it.
    let address = listen(&rotated).await;
    let server = Server::new(&format!("http://{address}/")).expect("server");
    taskies_mcp::commands::sign_in(&server, "alice", PASSWORD)
        .await
        .expect("signed in");
    let after = opaque_app_on(&fakes, &new, None).await;
    let address = listen(&after).await;
    let server = Server::new(&format!("http://{address}/")).expect("server");
    taskies_mcp::commands::sign_in(&server, "alice", PASSWORD)
        .await
        .expect("moved at the second sign-in");
}

/// The HTTP transport: MCP's Streamable HTTP with each caller's session token, as a sync
/// client of the API.
#[tokio::test]
async fn the_http_transport_runs_tools_with_the_callers_session() {
    let app = app().await;
    let address = listen(&app).await;
    let server = Server::new(&format!("http://{address}/")).expect("server");
    let mcp = taskies_mcp::http::router(server, vec!["https://allowed.example".to_owned()]);
    let alice = sign_up(&app, "alice").await;

    // A token is needed for everything.
    let ping = rpc(1, "ping", json!({}));
    let response = call(&mcp, "POST", "/mcp", None, Some(ping.clone())).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);

    let params = json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } });
    let response = call(
        &mcp,
        "POST",
        "/mcp",
        Some(&alice),
        Some(rpc(1, "initialize", params)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["result"]["protocolVersion"], "2025-06-18");
    assert!(response.body["result"]["capabilities"]["tools"].is_object());

    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let response = call(&mcp, "POST", "/mcp", Some(&alice), Some(note)).await;
    assert_eq!(response.status, StatusCode::ACCEPTED);

    let list = rpc(2, "tools/list", json!({}));
    let response = call(&mcp, "POST", "/mcp", Some(&alice), Some(list)).await;
    assert!(response.body.to_string().contains("search_tasks"));
    assert!(!response.body.to_string().contains("encrypted_sync"));

    // Tools run on the caller's records and write through the sync API.
    let add = tool(3, "add_task", json!({ "text": "Water the plants" }));
    let response = call(&mcp, "POST", "/mcp", Some(&alice), Some(add.clone())).await;
    assert_eq!(
        response.body["result"]["isError"], false,
        "{}",
        response.body
    );
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&alice), Some(json!({}))).await;
    assert!(pulled.body.to_string().contains("Water the plants"));

    // Each session sees its own account only.
    let bob = sign_up(&app, "bob").await;
    let search = tool(4, "search_tasks", json!({ "text": "plants" }));
    let mine = call(&mcp, "POST", "/mcp", Some(&alice), Some(search.clone())).await;
    assert!(mine.body.to_string().contains("Water the plants"));
    let theirs = call(&mcp, "POST", "/mcp", Some(&bob), Some(search.clone())).await;
    assert!(!theirs.body.to_string().contains("Water the plants"));

    // A batch answers each message; an empty or long one is refused.
    let batch = json!([rpc(5, "ping", json!({})), search.clone()]);
    let response = call(&mcp, "POST", "/mcp", Some(&alice), Some(batch)).await;
    assert_eq!(response.body.as_array().map(Vec::len), Some(2));
    let response = call(&mcp, "POST", "/mcp", Some(&alice), Some(json!([]))).await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);

    // An unknown protocol version, another method, and a foreign web page are refused.
    let request = axum::http::Request::post("/mcp")
        .header("authorization", format!("Bearer {alice}"))
        .header("content-type", "application/json")
        .header("mcp-protocol-version", "1999-01-01")
        .body(axum::body::Body::from(ping.to_string()))
        .expect("request");
    let response = crate::helpers::testing::send(mcp.clone(), request).await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    let response = call(&mcp, "GET", "/mcp", Some(&alice), None).await;
    assert_eq!(response.status, StatusCode::METHOD_NOT_ALLOWED);
    for (origin, status) in [
        ("https://evil.example", StatusCode::FORBIDDEN),
        ("https://allowed.example", StatusCode::OK),
    ] {
        let request = axum::http::Request::post("/mcp")
            .header("authorization", format!("Bearer {alice}"))
            .header("content-type", "application/json")
            .header("origin", origin)
            .body(axum::body::Body::from(ping.to_string()))
            .expect("request");
        let response = crate::helpers::testing::send(mcp.clone(), request).await;
        assert_eq!(response.status, status, "{origin}");
    }

    // An encrypted account cannot be read here.
    encrypt(&app, &bob).await;
    let response = call(&mcp, "POST", "/mcp", Some(&bob), Some(search.clone())).await;
    assert_eq!(response.body["result"]["isError"], true);
    assert_eq!(text(&response.body), taskies_mcp::http::ENCRYPTED);

    // A signed-out session gets 401 for a tool call, even with a warm cache.
    let response = call(&app, "POST", "/api/auth/logout", Some(&alice), None).await;
    assert!(response.status.is_success(), "{}", response.body);
    let response = call(&mcp, "POST", "/mcp", Some(&alice), Some(search)).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
}
