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
use serde_json::Value;
use taskies_core::DomainError;
use taskies_middleware::Caller;
use taskies_tools::rpc::{self, Outcome, Step, VERSIONS};
use utoipa_axum::router::OpenApiRouter;
use uuid::Uuid;

use crate::config::AppState;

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
}
