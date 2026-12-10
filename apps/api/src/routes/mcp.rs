//! The MCP endpoint (`docs/mcp.md`): Streamable HTTP, `POST /api/mcp`, behind rsauth's guard.
//!
//! It answers every request with one JSON object (no SSE stream, no sessions), which the
//! initialize-based protocol versions allow, so there is no GET stream: other methods get `405`.
//! The tools and the JSON-RPC messages live in `taskies-tools`; `McpService` in `taskies-core`
//! runs a tool on the caller's records. This module only handles HTTP.

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde_json::{Value, json};
use taskies_contracts::SyncRequest;
use taskies_core::{DomainError, ToolOutput};
use taskies_middleware::Caller;
use taskies_tools::rpc::{self, MAX_BATCH, Outcome, Step, VERSIONS};
use utoipa_axum::router::OpenApiRouter;
use uuid::Uuid;

use crate::config::AppState;
use crate::routes::sync::{to_change, to_response};

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().route("/mcp", post(mcp))
}

async fn mcp(
    State(state): State<AppState>,
    caller: Caller,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return reply(StatusCode::BAD_REQUEST, rpc::unparsable());
    };
    if let Some(version) = headers
        .get("mcp-protocol-version")
        .and_then(|value| value.to_str().ok())
        && !VERSIONS.contains(&version)
        && !calls(&message, "initialize")
    {
        return reply(StatusCode::BAD_REQUEST, rpc::unsupported(version));
    }
    match message {
        Value::Array(batch) if batch.is_empty() || batch.len() > MAX_BATCH => {
            reply(StatusCode::BAD_REQUEST, rpc::oversized(batch.len()))
        }
        Value::Array(batch) => {
            let mut answers = Vec::new();
            for item in batch {
                answers.extend(handle(&state, caller.user_id, item).await);
            }
            if answers.is_empty() {
                StatusCode::ACCEPTED.into_response()
            } else {
                Json(Value::Array(answers)).into_response()
            }
        }
        single => match handle(&state, caller.user_id, single).await {
            Some(answer) => Json(answer).into_response(),
            None => StatusCode::ACCEPTED.into_response(),
        },
    }
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

fn calls(message: &Value, method: &str) -> bool {
    message.get("method").and_then(Value::as_str) == Some(method)
}

/// Answers one JSON-RPC message; `None` for notifications and responses (nothing to answer).
async fn handle(state: &AppState, user: Uuid, message: Value) -> Option<Value> {
    let call = match rpc::handle(message) {
        Step::Silent => return None,
        Step::Answer(answer) => return Some(answer),
        Step::Call(call) => call,
    };
    let name = call.name.as_str();
    if name == rpc::SYNC {
        let outcome = records(state, user, call.arguments).await;
        return Some(rpc::answer(call.id, name, outcome));
    }
    let outcome = match state.mcp.call(user, name, call.arguments).await {
        Ok(Some(output)) => {
            tracing::info!(user_id = %user, tool = name, "api.mcp.tool-called");
            Outcome::Done(output)
        }
        Ok(None) => Outcome::Unknown,
        Err(error @ DomainError::Internal { .. }) => {
            tracing::error!(user_id = %user, tool = name, error = %error, "api.mcp.tool-failed");
            Outcome::Failed
        }
        // Rule and validation failures are results the model can read and act on.
        Err(error) => Outcome::Refused(error.to_string()),
    };
    Some(rpc::answer(call.id, name, outcome))
}

/// The local bridge's tool: the caller's records as stored, and the vault's key id.
async fn records(state: &AppState, user: Uuid, arguments: Value) -> Outcome {
    let request: SyncRequest = match serde_json::from_value(arguments) {
        Ok(request) => request,
        Err(error) => return Outcome::Refused(format!("Invalid arguments: {error}.")),
    };
    let push = request.push.into_iter().map(to_change).collect();
    match state
        .mcp
        .sync(user, request.cursor.unwrap_or(0), push)
        .await
    {
        Ok(None) => Outcome::Done(ToolOutput {
            text: "End-to-end encryption is off for this account.".to_owned(),
            data: json!({ "kid": null }),
        }),
        Ok(Some((kid, synced))) => {
            let mut data = serde_json::to_value(to_response(synced)).unwrap_or(Value::Null);
            data["kid"] = Value::String(kid);
            Outcome::Done(ToolOutput {
                text: "Encrypted records.".to_owned(),
                data,
            })
        }
        Err(error @ DomainError::Internal { .. }) => {
            tracing::error!(user_id = %user, error = %error, "api.mcp.sync-failed");
            Outcome::Failed
        }
        Err(error) => Outcome::Refused(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use serde_json::{Value, json};

    use crate::helpers::testing::{app, call, sign_up};

    fn rpc(id: i64, method: &str, params: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
    }

    #[tokio::test]
    async fn needs_a_token() {
        let app = app().await;
        let body = rpc(1, "ping", json!({}));
        let response = call(&app, "POST", "/api/mcp", None, Some(body)).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn initialize_negotiates_the_version() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let params = json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } });
        let response = call(
            &app,
            "POST",
            "/api/mcp",
            Some(&token),
            Some(rpc(1, "initialize", params)),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.body["id"], 1);
        assert_eq!(response.body["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(response.body["result"]["serverInfo"]["name"], "taskies");
        assert!(response.body["result"]["capabilities"]["tools"].is_object());

        let unknown = json!({ "protocolVersion": "1999-01-01" });
        let response = call(
            &app,
            "POST",
            "/api/mcp",
            Some(&token),
            Some(rpc(2, "initialize", unknown)),
        )
        .await;
        assert_eq!(response.body["result"]["protocolVersion"], "2025-11-25");
    }

    #[tokio::test]
    async fn notifications_get_202_and_ping_works() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(note)).await;
        assert_eq!(response.status, StatusCode::ACCEPTED);
        let response = call(
            &app,
            "POST",
            "/api/mcp",
            Some(&token),
            Some(rpc(7, "ping", json!({}))),
        )
        .await;
        assert_eq!(
            response.body,
            json!({ "jsonrpc": "2.0", "id": 7, "result": {} })
        );
    }

    #[tokio::test]
    async fn lists_tools_with_schemas() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let response = call(
            &app,
            "POST",
            "/api/mcp",
            Some(&token),
            Some(rpc(1, "tools/list", json!({}))),
        )
        .await;
        let tools = response.body["result"]["tools"].as_array().expect("tools");
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        for wanted in [
            "list_projects",
            "search_tasks",
            "add_task",
            "complete_task",
            "get_today",
        ] {
            assert!(names.contains(&wanted), "{wanted} missing in {names:?}");
        }
        assert_eq!(tools[0]["inputSchema"]["type"], "object");
    }

    #[tokio::test]
    async fn calls_tools_for_the_caller_only() {
        let app = app().await;
        let alice = sign_up(&app, "alice").await;
        let bob = sign_up(&app, "bob").await;
        let add = rpc(
            1,
            "tools/call",
            json!({ "name": "add_task", "arguments": { "text": "Buy milk tomorrow p1" } }),
        );
        let response = call(&app, "POST", "/api/mcp", Some(&alice), Some(add)).await;
        let result = &response.body["result"];
        assert_eq!(result["isError"], false);
        assert_eq!(result["structuredContent"]["task"]["title"], "Buy milk");
        assert!(
            result["content"][0]["text"]
                .as_str()
                .expect("text")
                .starts_with("Added:")
        );

        let search = rpc(
            2,
            "tools/call",
            json!({ "name": "search_tasks", "arguments": { "text": "milk" } }),
        );
        let mine = call(&app, "POST", "/api/mcp", Some(&alice), Some(search.clone())).await;
        assert_eq!(mine.body["result"]["structuredContent"]["count"], 1);
        let theirs = call(&app, "POST", "/api/mcp", Some(&bob), Some(search)).await;
        assert_eq!(theirs.body["result"]["structuredContent"]["count"], 0);

        // The task is a normal synced record: a device pulls it.
        let pull = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(&alice),
            Some(json!({ "cursor": 0 })),
        )
        .await;
        let kinds: Vec<&str> = pull.body["pull"]
            .as_array()
            .expect("pull")
            .iter()
            .filter_map(|record| record["kind"].as_str())
            .collect();
        assert!(kinds.contains(&"tasks"), "{kinds:?}");
    }

    #[tokio::test]
    async fn tool_failures_are_results_and_protocol_errors_are_errors() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let bad = rpc(
            1,
            "tools/call",
            json!({ "name": "get_task", "arguments": { "id": "nope" } }),
        );
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(bad)).await;
        assert_eq!(response.body["result"]["isError"], true);
        assert!(
            response.body["result"]["content"][0]["text"]
                .as_str()
                .expect("text")
                .contains("not found")
        );

        let unknown = rpc(2, "tools/call", json!({ "name": "nope" }));
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(unknown)).await;
        assert_eq!(response.body["error"]["code"], -32602);
        let response = call(
            &app,
            "POST",
            "/api/mcp",
            Some(&token),
            Some(rpc(3, "resources/list", json!({}))),
        )
        .await;
        assert_eq!(response.body["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn other_methods_are_not_allowed() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let response = call(&app, "GET", "/api/mcp", Some(&token), None).await;
        assert_eq!(response.status, StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn batches_are_answered_in_order_and_bounded() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let batch = json!([rpc(1, "ping", json!({})), note, rpc(2, "ping", json!({}))]);
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(batch)).await;
        assert_eq!(response.status, StatusCode::OK);
        let ids: Vec<&Value> = response
            .body
            .as_array()
            .expect("batch answer")
            .iter()
            .map(|answer| &answer["id"])
            .collect();
        assert_eq!(ids, [&json!(1), &json!(2)]);

        let notes = json!([note_only(), note_only()]);
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(notes)).await;
        assert_eq!(response.status, StatusCode::ACCEPTED);

        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(json!([]))).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST);
        assert_eq!(response.body["error"]["code"], -32600);
        assert_eq!(response.body["error"]["message"], "The batch is empty.");

        let long: Vec<Value> = (0..=20).map(|id| rpc(id, "ping", json!({}))).collect();
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(json!(long))).await;
        assert_eq!(response.status, StatusCode::BAD_REQUEST);
        assert_eq!(response.body["error"]["code"], -32600);
    }

    fn note_only() -> Value {
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
    }

    #[tokio::test]
    async fn malformed_messages_get_protocol_errors() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        for body in [json!("text"), json!(42), json!({ "id": 1 }), json!([1, 2])] {
            let response = call(&app, "POST", "/api/mcp", Some(&token), Some(body.clone())).await;
            assert!(
                response.status == StatusCode::OK || response.status == StatusCode::BAD_REQUEST,
                "{body}: {}",
                response.status
            );
            let first = if response.body.is_array() {
                &response.body[0]
            } else {
                &response.body
            };
            assert_eq!(first["error"]["code"], -32600, "{body}: {}", response.body);
        }
        let unknown = rpc(
            1,
            "tools/call",
            json!({ "name": "search_tasks", "arguments": 5 }),
        );
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(unknown)).await;
        assert!(response.body.get("error").is_some() || response.body["result"]["isError"] == true);
    }

    #[tokio::test]
    async fn refuses_unparsable_bodies_and_unknown_versions() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let send = |body: &'static str, version: Option<&'static str>| {
            let mut request = Request::post("/api/mcp")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json");
            if let Some(version) = version {
                request = request.header("mcp-protocol-version", version);
            }
            app.clone()
                .oneshot(request.body(Body::from(body)).expect("request"))
        };
        let response = send("{ not json", None).await.expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let response = send(ping, Some("1999-01-01")).await.expect("response");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = send(ping, Some("2025-06-18")).await.expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        // initialize negotiates, whatever the header says.
        let initialize = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#;
        let response = send(initialize, Some("1999-01-01"))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn the_bridge_tool_reports_plain_accounts_without_touching_records() {
        let app = app().await;
        let token = sign_up(&app, "alice").await;
        let push = json!({ "push": [{
            "kind": "labels", "id": "l1", "updatedAt": 1, "base": null,
            "data": { "id": "l1", "name": "Home", "createdAt": 1, "updatedAt": 1 },
        }] });
        let body = rpc(
            1,
            "tools/call",
            json!({ "name": "encrypted_sync", "arguments": push }),
        );
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(body)).await;
        assert_eq!(response.status, StatusCode::OK, "{}", response.body);
        assert_eq!(
            response.body["result"]["structuredContent"]["kid"],
            Value::Null
        );
        let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
        assert_eq!(status.body["data"]["seq"], 0, "nothing was written");

        let bad = rpc(
            2,
            "tools/call",
            json!({ "name": "encrypted_sync", "arguments": { "cursor": "x" } }),
        );
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(bad)).await;
        assert_eq!(
            response.body["result"]["isError"], true,
            "{}",
            response.body
        );
    }

    /// The local bridge (`apps/mcp`) against the real routes over a socket: it runs the tools
    /// on the device for an account with a vault, and the server only ever holds ciphertext.
    #[tokio::test]
    async fn a_local_bridge_serves_an_encrypted_account() {
        use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
        use taskies_mcp::{Bridge, Profile, Store};

        let app = app().await;
        let token = sign_up(&app, "alice").await;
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
        let response = call(&app, "POST", "/api/auth/vault", Some(&token), Some(vault)).await;
        assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("listener");
        let address = listener.local_addr().expect("address");
        let served = app
            .clone()
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        tokio::spawn(async move { axum::serve(listener, served).await });

        let folder = std::env::temp_dir().join(format!("taskies-mcp-e2e-{}", std::process::id()));
        let path = folder.join("default.json");
        let profile = Profile {
            server: format!("http://{address}/"),
            token: token.clone(),
            keys: Some(keys.export().to_string()),
            kid: Some(taskies_mcp::vault::kid(&keys)),
            epoch: 1,
        };
        Store::File(path.clone()).save(&profile).expect("profile");

        let add = rpc(
            1,
            "tools/call",
            json!({ "name": "add_task", "arguments": { "text": "Buy oat milk" } }),
        );
        let mut bridge = Bridge::new(Store::File(path.clone()));
        let answer = bridge.line(&add.to_string()).await.expect("answer");
        assert_eq!(answer["result"]["isError"], false, "{answer}");

        // A new bridge reads it back from the server and decrypts it.
        let search = rpc(
            2,
            "tools/call",
            json!({ "name": "search_tasks", "arguments": { "text": "oat" } }),
        );
        let mut fresh = Bridge::new(Store::File(path.clone()));
        let answer = fresh.line(&search.to_string()).await.expect("answer");
        let text = answer["result"]["content"][0]["text"]
            .as_str()
            .expect("text");
        assert!(text.contains("Buy oat milk"), "{answer}");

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

        // The server's own endpoint still refuses the account.
        let response = call(&app, "POST", "/api/mcp", Some(&token), Some(search)).await;
        assert_eq!(response.body["result"]["isError"], true);

        // The bridge keeps the stored records to itself.
        let raw = rpc(
            5,
            "tools/call",
            json!({ "name": "encrypted_sync", "arguments": { "push": [] } }),
        );
        let answer = fresh.line(&raw.to_string()).await.expect("answer");
        assert!(answer["error"].is_object(), "{answer}");

        // A locked device answers without asking the server, and says how to unlock.
        let mut locked = profile.clone();
        locked.keys = None;
        Store::File(path.clone()).save(&locked).expect("profile");
        let answer = Bridge::new(Store::File(path.clone()))
            .line(&add.to_string())
            .await
            .expect("answer");
        assert_eq!(answer["result"]["isError"], true);
        assert!(
            answer["result"]["content"][0]["text"]
                .as_str()
                .expect("text")
                .contains("locked")
        );

        // A device that never unlocked asks the server, which refuses: also "locked".
        locked.kid = None;
        Store::File(path.clone()).save(&locked).expect("profile");
        let answer = Bridge::new(Store::File(path.clone()))
            .line(&add.to_string())
            .await
            .expect("answer");
        assert_eq!(answer["result"]["isError"], true);
        assert!(
            answer["result"]["content"][0]["text"]
                .as_str()
                .expect("text")
                .contains("locked")
        );

        // An account without a vault goes to the server's endpoint unchanged...
        let bob = sign_up(&app, "bob").await;
        let mut plain = profile.clone();
        plain.token = bob;
        plain.keys = None;
        plain.kid = None;
        Store::File(path.clone()).save(&plain).expect("profile");
        let answer = Bridge::new(Store::File(path.clone()))
            .line(&add.to_string())
            .await
            .expect("answer");
        assert_eq!(answer["result"]["isError"], false, "{answer}");

        // The bridge's tool reports no key for it, reads nothing, and is not listed.
        let records = rpc(
            3,
            "tools/call",
            json!({ "name": "encrypted_sync", "arguments": { "cursor": 0 } }),
        );
        let response = call(&app, "POST", "/api/mcp", Some(&plain.token), Some(records)).await;
        assert_eq!(
            response.body["result"]["structuredContent"],
            json!({ "kid": null })
        );
        let list = rpc(4, "tools/list", json!({}));
        let response = call(&app, "POST", "/api/mcp", Some(&plain.token), Some(list)).await;
        assert!(!response.body.to_string().contains("encrypted_sync"));

        // ...but a device that holds a key refuses a server that says there is no vault.
        plain.keys = profile.keys.clone();
        plain.kid = profile.kid.clone();
        Store::File(path.clone()).save(&plain).expect("profile");
        let answer = Bridge::new(Store::File(path.clone()))
            .line(&add.to_string())
            .await
            .expect("answer");
        assert_eq!(answer["result"]["isError"], true);
        assert!(
            answer["result"]["content"][0]["text"]
                .as_str()
                .expect("text")
                .contains("turned off")
        );
        let _ = std::fs::remove_dir_all(folder);
    }

    /// Drops the fields that differ between two runs of one script (ids, times, and `today`,
    /// as the server runs on a fixed clock and the bridge on the real one), so the answers of a
    /// plain and an encrypted account can be compared.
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

    /// One script of every tool, run on a plain account through the server's endpoint and on
    /// an encrypted account through the local bridge: the answers match, and the encrypted
    /// account's records on the server stay envelopes.
    #[tokio::test]
    async fn every_tool_answers_alike_with_and_without_encryption() {
        use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
        use taskies_mcp::{Bridge, Profile, Store};

        let app = app().await;
        let plain = sign_up(&app, "plain").await;
        let sealed = sign_up(&app, "sealed").await;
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
        let response = call(&app, "POST", "/api/auth/vault", Some(&sealed), Some(vault)).await;
        assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("listener");
        let address = listener.local_addr().expect("address");
        let served = app
            .clone()
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        tokio::spawn(async move { axum::serve(listener, served).await });
        let folder = std::env::temp_dir().join(format!(
            "taskies-mcp-alike-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let path = folder.join("default.json");
        let profile = Profile {
            server: format!("http://{address}/"),
            token: sealed.clone(),
            keys: Some(keys.export().to_string()),
            kid: Some(taskies_mcp::vault::kid(&keys)),
            epoch: 1,
        };
        Store::File(path.clone()).save(&profile).expect("profile");
        let mut bridge = Bridge::new(Store::File(path));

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
        let mut ids: [std::collections::HashMap<String, String>; 2] = Default::default();
        for (index, (name, arguments, target)) in steps.into_iter().enumerate() {
            let mut answers = Vec::new();
            for (side, ids) in ids.iter_mut().enumerate() {
                let mut arguments = arguments.clone();
                if let Some(title) = target {
                    arguments["id"] = json!(ids.get(title).expect("known task"));
                }
                let id = i64::try_from(index).expect("small");
                let message = rpc(
                    id,
                    "tools/call",
                    json!({ "name": name, "arguments": arguments }),
                );
                let answer = if side == 0 {
                    call(&app, "POST", "/api/mcp", Some(&plain), Some(message))
                        .await
                        .body
                } else {
                    bridge.line(&message.to_string()).await.expect("answer")
                };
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
}
