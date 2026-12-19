//! MCP's JSON-RPC messages, without the transport (`docs/mcp.md`).
//!
//! [`handle`] answers one message. A `tools/call` comes back as [`Step::Call`], so the caller
//! loads the records, runs [`crate::call`] (or its own wrapper around it, async or not), and
//! answers with [`answer`]. Transport concerns (HTTP status codes, headers, batches) stay with
//! the caller.

use serde_json::{Value, json};

use crate::call::Output;
use crate::error::ToolError;
use crate::specs::tools;

/// Protocol versions the server speaks, newest first.
pub const VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];

/// Most messages one batch may hold. Every message can run a tool over all of the caller's
/// records, so a long batch would hold the MCP server for one request.
pub const MAX_BATCH: usize = 20;

/// JSON-RPC error codes.
pub const PARSE_ERROR: i64 = -32700;
pub const INVALID_REQUEST: i64 = -32600;
pub const NO_METHOD: i64 = -32601;
pub const INVALID_PARAMS: i64 = -32602;
pub const INTERNAL: i64 = -32603;

const INSTRUCTIONS: &str = "Taskies task manager. Use search_tasks with the filter language for \
queries, add_task with quick-add syntax to create tasks, and complete_task to finish them (a \
repeating task moves to its next date instead of closing). Dates are YYYY-MM-DD; pass \
utcOffsetMinutes when 'today' matters.";

/// What a connection may do: every tool, or only the tools that never change data.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Access {
    #[default]
    Full,
    ReadOnly,
}

/// The answer to a tool that changes data on a read-only connection.
pub const READ_ONLY: &str = "This connection is read-only, so it cannot change tasks. Connect again without read-only access to make changes.";

/// What to do with one message.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// Nothing to answer: a notification or a client's response.
    Silent,
    /// The answer to send.
    Answer(Value),
    /// A tool to run; answer it with [`answer`].
    Call(Call),
}

/// A `tools/call` request.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub id: Value,
    pub name: String,
    pub arguments: Value,
}

/// How a tool call ended, for [`answer`].
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// The tool ran.
    Done(Output),
    /// No tool has that name: a protocol error.
    Unknown,
    /// A rule or an argument refused the call: a result with `isError`, which the model can
    /// read and act on.
    Refused(String),
    /// The server failed: a protocol error with a generic message.
    Failed,
}

impl From<Result<Option<Output>, ToolError>> for Outcome {
    fn from(result: Result<Option<Output>, ToolError>) -> Self {
        match result {
            Ok(Some(output)) => Self::Done(output),
            Ok(None) => Self::Unknown,
            Err(ToolError::Internal { .. }) => Self::Failed,
            Err(error) => Self::Refused(error.to_string()),
        }
    }
}

/// A JSON-RPC error response.
pub fn failure(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

/// A JSON-RPC result response.
pub fn success(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// The error for a body that is not JSON.
pub fn unparsable() -> Value {
    failure(Value::Null, PARSE_ERROR, "The body is not valid JSON.")
}

/// The error for an empty batch or one longer than [`MAX_BATCH`].
pub fn oversized(length: usize) -> Value {
    let message = if length == 0 {
        "The batch is empty.".to_owned()
    } else {
        format!("A batch can hold at most {MAX_BATCH} messages.")
    };
    failure(Value::Null, INVALID_REQUEST, message)
}

/// The error for a protocol version the server does not speak.
pub fn unsupported(version: &str) -> Value {
    let mut error = failure(
        Value::Null,
        INVALID_PARAMS,
        format!("Unsupported protocol version '{version}'."),
    );
    error["error"]["data"] = json!({ "supported": VERSIONS });
    error
}

/// Answers one JSON-RPC message (not a batch) for a connection with `access`: a read-only one
/// lists only the read-only tools and answers a call of another with [`READ_ONLY`].
pub fn handle(message: Value, access: Access) -> Step {
    let Some(method) = message.get("method").and_then(Value::as_str) else {
        // A client response or something that is no request at all.
        return if message.get("result").is_some() || message.get("error").is_some() {
            Step::Silent
        } else {
            Step::Answer(failure(
                Value::Null,
                INVALID_REQUEST,
                "Not a JSON-RPC request.",
            ))
        };
    };
    // A request without an id is a notification: never answered.
    let Some(id) = message.get("id").cloned() else {
        return Step::Silent;
    };
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => Step::Answer(success(id, initialize(&params))),
        "ping" => Step::Answer(success(id, json!({}))),
        "tools/list" => Step::Answer(success(id, list(access))),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Step::Answer(failure(id, INVALID_PARAMS, "tools/call needs a tool name."));
            };
            let writes = tools()
                .iter()
                .any(|tool| tool.name == name && !tool.read_only);
            if access == Access::ReadOnly && writes {
                return Step::Answer(answer(id, name, Outcome::Refused(READ_ONLY.to_owned())));
            }
            Step::Call(Call {
                id,
                name: name.to_owned(),
                arguments: params.get("arguments").cloned().unwrap_or(Value::Null),
            })
        }
        other => Step::Answer(failure(
            id,
            NO_METHOD,
            format!("Method not found: {other}."),
        )),
    }
}

/// The response to a [`Step::Call`].
pub fn answer(id: Value, name: &str, outcome: Outcome) -> Value {
    match outcome {
        Outcome::Done(output) => success(
            id,
            json!({
                "content": [{ "type": "text", "text": output.text }],
                "structuredContent": output.data,
                "isError": false,
            }),
        ),
        Outcome::Unknown => failure(id, INVALID_PARAMS, format!("Unknown tool: {name}.")),
        Outcome::Refused(message) => success(
            id,
            json!({
                "content": [{ "type": "text", "text": message }],
                "isError": true,
            }),
        ),
        Outcome::Failed => failure(id, INTERNAL, "The tool failed. Try again later."),
    }
}

fn initialize(params: &Value) -> Value {
    let asked = params.get("protocolVersion").and_then(Value::as_str);
    let version = asked
        .filter(|asked| VERSIONS.contains(asked))
        .unwrap_or(VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": "taskies", "title": "Taskies", "version": env!("CARGO_PKG_VERSION") },
        "instructions": INSTRUCTIONS,
    })
}

fn list(access: Access) -> Value {
    let tools: Vec<Value> = tools()
        .into_iter()
        .filter(|tool| access == Access::Full || tool.read_only)
        .map(|tool| {
            json!({
                "name": tool.name,
                "description": tool.description,
                "inputSchema": tool.schema,
                "annotations": {
                    "readOnlyHint": tool.read_only,
                    "destructiveHint": tool.name == "delete_task",
                    "openWorldHint": false,
                },
            })
        })
        .collect();
    json!({ "tools": tools })
}
