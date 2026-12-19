use serde_json::{Value, json};

use crate::rpc::{self, Access, Call, Outcome, Step};
use crate::{Output, Put, Record, ToolError, call, tools};

fn now() -> i64 {
    "2026-12-04T10:00:00Z"
        .parse::<jiff::Timestamp>()
        .expect("time")
        .as_millisecond()
}

fn record(kind: &str, id: &str, data: Value) -> Record {
    Record {
        kind: kind.to_owned(),
        id: id.to_owned(),
        data: Some(data),
    }
}

/// A store in memory: the records plus a counter for new ids.
struct Store {
    records: Vec<Record>,
    next: u32,
}

impl Store {
    fn new() -> Self {
        Self {
            records: vec![
                record(
                    "projects",
                    "inbox",
                    json!({ "id": "inbox", "name": "Inbox", "inbox": true, "createdAt": 1, "updatedAt": 1 }),
                ),
                record(
                    "projects",
                    "home",
                    json!({ "id": "home", "name": "Home", "createdAt": 1, "updatedAt": 1 }),
                ),
            ],
            next: 0,
        }
    }

    fn run(
        &mut self,
        name: &str,
        arguments: Value,
    ) -> Result<Option<(Output, Vec<Put>)>, ToolError> {
        let next = &mut self.next;
        let mut ids = || {
            *next += 1;
            format!("id-{next}")
        };
        let result = call(&self.records, name, arguments, now(), &mut ids)?;
        if let Some((_, puts)) = &result {
            for put in puts {
                self.records
                    .retain(|record| !(record.kind == put.kind && record.id == put.id));
                self.records.push(Record {
                    kind: put.kind.clone(),
                    id: put.id.clone(),
                    data: put.data.clone(),
                });
            }
        }
        Ok(result)
    }

    fn data(&mut self, name: &str, arguments: Value) -> Value {
        self.run(name, arguments)
            .expect("tool ran")
            .expect("tool exists")
            .0
            .data
    }
}

#[test]
fn lists_every_tool_with_an_object_schema() {
    let tools = tools();
    assert!(tools.len() >= 12);
    for tool in tools {
        assert_eq!(tool.schema["type"], "object", "{}", tool.name);
        assert!(!tool.description.is_empty());
    }
}

#[test]
fn list_projects_reads_the_records_and_writes_nothing() {
    let mut store = Store::new();
    let (output, puts) = store
        .run("list_projects", json!({}))
        .expect("ran")
        .expect("exists");
    assert_eq!(output.data["projects"].as_array().expect("array").len(), 2);
    assert!(output.text.starts_with("Projects: 2"));
    assert!(puts.is_empty());
}

#[test]
fn add_task_reads_quick_add_and_creates_labels() {
    let mut store = Store::new();
    let (output, puts) = store
        .run(
            "add_task",
            json!({ "text": "Pay rent every month on the 1st #Home @bills p1" }),
        )
        .expect("ran")
        .expect("exists");
    let task = &output.data["task"];
    assert_eq!(task["title"], "Pay rent");
    assert_eq!(task["projectId"], "home");
    assert_eq!(task["priority"], 1);
    assert_eq!(task["labelNames"], json!(["bills"]));
    assert_eq!(task["due"]["date"], "2027-01-01");
    let kinds: Vec<&str> = puts.iter().map(|put| put.kind.as_str()).collect();
    assert_eq!(kinds, ["labels", "tasks"]);
    assert!(puts.iter().all(|put| put.updated_at == now()));
}

#[test]
fn an_account_without_an_inbox_gets_one() {
    let mut store = Store::new();
    store.records.clear();
    let added = store.data("add_task", json!({ "text": "First" }));
    assert_eq!(added["task"]["projectId"], "inbox");
    assert!(
        store
            .records
            .iter()
            .any(|record| record.kind == "projects" && record.id == "inbox")
    );
}

#[test]
fn completing_a_recurring_task_moves_it_to_its_next_date() {
    let mut store = Store::new();
    let added = store.data(
        "add_task",
        json!({ "text": "Pay rent every month on the 1st" }),
    );
    let id = added["task"]["id"].as_str().expect("id").to_owned();
    let done = store.data("complete_task", json!({ "id": id }));
    assert_eq!(done["rescheduled"]["date"], "2027-02-01");
    let task = &store.data("get_task", json!({ "id": id }))["task"];
    assert_eq!(task["completed"], false);
    assert_eq!(task["due"]["date"], "2027-02-01");
}

#[test]
fn deleting_writes_tombstones_for_the_subtree() {
    let mut store = Store::new();
    let parent = store.data("add_task", json!({ "text": "Trip" }));
    let parent_id = parent["task"]["id"].as_str().expect("id").to_owned();
    store.data("add_task", json!({ "text": "Pack", "parentId": parent_id }));
    let (_, puts) = store
        .run("delete_task", json!({ "id": parent_id }))
        .expect("ran")
        .expect("exists");
    assert_eq!(puts.len(), 2);
    assert!(puts.iter().all(|put| put.data.is_none()));
}

#[test]
fn unknown_tools_are_none() {
    let mut store = Store::new();
    assert!(store.run("nope", json!({})).expect("ok").is_none());
}

#[test]
fn bad_arguments_are_validation_errors() {
    let mut store = Store::new();
    let error = store
        .run("add_task", json!({ "text": "x", "due": "tomorrow-ish" }))
        .expect_err("refused");
    assert!(
        matches!(&error, ToolError::Validation { field: Some(field), .. } if field == "due"),
        "{error:?}"
    );
    assert!(error.to_string().contains("YYYY-MM-DD"));
    let error = store.run("add_task", json!({})).expect_err("refused");
    assert!(error.to_string().contains("Invalid arguments"), "{error}");
    let error = store
        .run("get_task", json!({ "id": "nope" }))
        .expect_err("refused");
    assert_eq!(error.to_string(), "Task with id 'nope' not found");
}

#[test]
fn a_failed_call_writes_nothing() {
    let mut store = Store::new();
    let before = store.records.clone();
    store
        .run(
            "add_task",
            json!({ "text": "x", "labels": ["new"], "due": "bad" }),
        )
        .expect_err("refused");
    assert_eq!(store.records, before);
}

fn request(id: i64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn answered(step: Step) -> Value {
    match step {
        Step::Answer(value) => value,
        other => panic!("expected an answer, got {other:?}"),
    }
}

#[test]
fn initialize_negotiates_the_version() {
    let asked = answered(rpc::handle(
        request(1, "initialize", json!({ "protocolVersion": "2025-06-18" })),
        Access::Full,
    ));
    assert_eq!(asked["id"], 1);
    assert_eq!(asked["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(asked["result"]["serverInfo"]["name"], "taskies");
    assert!(asked["result"]["capabilities"]["tools"].is_object());
    let unknown = answered(rpc::handle(
        request(2, "initialize", json!({ "protocolVersion": "1999-01-01" })),
        Access::Full,
    ));
    assert_eq!(unknown["result"]["protocolVersion"], rpc::VERSIONS[0]);
}

#[test]
fn ping_notifications_and_responses() {
    assert_eq!(
        answered(rpc::handle(request(7, "ping", json!({})), Access::Full)),
        json!({ "jsonrpc": "2.0", "id": 7, "result": {} })
    );
    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    assert_eq!(rpc::handle(note, Access::Full), Step::Silent);
    let response = json!({ "jsonrpc": "2.0", "id": 3, "result": {} });
    assert_eq!(rpc::handle(response, Access::Full), Step::Silent);
    let junk = answered(rpc::handle(json!({ "hello": 1 }), Access::Full));
    assert_eq!(junk["error"]["code"], rpc::INVALID_REQUEST);
    let missing = answered(rpc::handle(
        request(4, "resources/list", json!({})),
        Access::Full,
    ));
    assert_eq!(missing["error"]["code"], rpc::NO_METHOD);
}

#[test]
fn tools_list_has_schemas_and_hints() {
    let listed = answered(rpc::handle(
        request(1, "tools/list", json!({})),
        Access::Full,
    ));
    let tools = listed["result"]["tools"].as_array().expect("tools");
    assert_eq!(tools.len(), crate::tools().len());
    assert_eq!(tools[0]["inputSchema"]["type"], "object");
    let delete = tools
        .iter()
        .find(|tool| tool["name"] == "delete_task")
        .expect("delete_task");
    assert_eq!(delete["annotations"]["destructiveHint"], true);
}

#[test]
fn a_read_only_connection_lists_and_runs_only_reads() {
    let listed = answered(rpc::handle(
        request(1, "tools/list", json!({})),
        Access::ReadOnly,
    ));
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(names.contains(&"search_tasks"));
    assert!(!names.contains(&"add_task"));
    let refused = answered(rpc::handle(
        request(2, "tools/call", json!({ "name": "delete_task" })),
        Access::ReadOnly,
    ));
    assert_eq!(refused["result"]["isError"], true);
    assert_eq!(refused["result"]["content"][0]["text"], rpc::READ_ONLY);
    let read = rpc::handle(
        request(3, "tools/call", json!({ "name": "search_tasks" })),
        Access::ReadOnly,
    );
    assert!(matches!(read, Step::Call(_)));
}

#[test]
fn tools_call_comes_back_to_the_caller_and_errors_become_is_error() {
    let step = rpc::handle(
        request(
            5,
            "tools/call",
            json!({ "name": "get_task", "arguments": { "id": "nope" } }),
        ),
        Access::Full,
    );
    let Step::Call(Call {
        id,
        name,
        arguments,
    }) = step
    else {
        panic!("expected a call, got {step:?}");
    };
    assert_eq!(name, "get_task");
    let mut store = Store::new();
    let result = store
        .run(&name, arguments)
        .map(|found| found.map(|(output, _)| output));
    let answer = rpc::answer(id, &name, Outcome::from(result));
    assert_eq!(answer["id"], 5);
    assert_eq!(answer["result"]["isError"], true);
    assert!(
        answer["result"]["content"][0]["text"]
            .as_str()
            .expect("text")
            .contains("not found")
    );

    let unknown = rpc::answer(json!(6), "nope", Outcome::Unknown);
    assert_eq!(unknown["error"]["code"], rpc::INVALID_PARAMS);
    assert_eq!(unknown["error"]["message"], "Unknown tool: nope.");
    let failed = rpc::answer(
        json!(7),
        "get_task",
        Outcome::from(Err(ToolError::internal("mcp.clock.range", "out of range"))),
    );
    assert_eq!(failed["error"]["code"], rpc::INTERNAL);
    let nameless = answered(rpc::handle(
        request(8, "tools/call", json!({})),
        Access::Full,
    ));
    assert_eq!(nameless["error"]["code"], rpc::INVALID_PARAMS);
}

#[test]
fn a_successful_call_has_text_and_structured_content() {
    let mut store = Store::new();
    let result = store
        .run("list_projects", json!({}))
        .map(|found| found.map(|(output, _)| output));
    let answer = rpc::answer(json!(1), "list_projects", Outcome::from(result));
    assert_eq!(answer["result"]["isError"], false);
    assert!(answer["result"]["structuredContent"]["projects"].is_array());
    assert!(
        answer["result"]["content"][0]["text"]
            .as_str()
            .expect("text")
            .starts_with("Projects:")
    );
}
