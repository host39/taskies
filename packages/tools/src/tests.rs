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
        joined: false,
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
                    joined: false,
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
fn task_creation_uses_the_canonical_inbox() {
    let mut store = Store::new();
    store.records.insert(
        0,
        record(
            "projects",
            "another",
            json!({ "id": "another", "name": "Another List", "inbox": true, "createdAt": 1, "updatedAt": 1 }),
        ),
    );
    let added = store.data("add_task", json!({ "text": "First" }));
    assert_eq!(added["task"]["projectId"], "inbox");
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
        request(4, "prompts/list", json!({})),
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
fn reminder_tool_schema_can_roundtrip_interval_reminders() {
    let listed = answered(rpc::handle(
        request(1, "tools/list", json!({})),
        Access::Full,
    ));
    let tools = listed["result"]["tools"].as_array().expect("tools");
    let interval = json!({
        "kind": "interval",
        "at": "2027-01-03T08:30:00",
        "minutes": 43_201
    });
    let mut store = Store::new();
    let task = store.data("add_task", json!({ "text": "Remember the appointment" }));
    let id = &task["task"]["id"];
    store.data("update_task", json!({ "id": id, "reminders": [&interval] }));
    let saved = store.data("get_task", json!({ "id": id }));
    let mut reminders = saved["task"]["reminders"]
        .as_array()
        .expect("reminders")
        .clone();
    assert_eq!(reminders, vec![interval.clone()]);
    for (name, selection, addition) in [
        (
            "update_task",
            json!({ "id": id }),
            json!({ "kind": "atDue" }),
        ),
        (
            "update_tasks",
            json!({ "ids": [id] }),
            json!({ "kind": "beforeDue", "minutes": 30 }),
        ),
    ] {
        let tool = tools
            .iter()
            .find(|tool| tool["name"] == name)
            .expect("tool");
        let variants = tool["inputSchema"]["properties"]["reminders"]["items"]["anyOf"]
            .as_array()
            .expect("reminder variants");
        let schema = |kind: &str| {
            variants
                .iter()
                .find(|variant| variant["properties"]["kind"]["enum"] == json!([kind]))
                .expect("reminder schema")
        };
        let interval_schema = schema("interval");
        assert_eq!(
            interval_schema["required"],
            json!(["kind", "at", "minutes"])
        );
        assert_eq!(
            interval_schema["properties"]["minutes"]["maximum"],
            u32::MAX
        );
        assert_eq!(
            schema("beforeDue")["properties"]["minutes"]["maximum"],
            taskies_domain::model::MAX_BEFORE
        );

        reminders.push(addition);
        let mut arguments = selection;
        arguments["reminders"] = json!(reminders);
        store.data(name, arguments);
        let saved = store.data("get_task", json!({ "id": id }));
        assert_eq!(saved["task"]["reminders"], json!(reminders));
    }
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
    let Step::Call(call) = step else {
        panic!("expected a call, got {step:?}");
    };
    assert_eq!(call.name, "get_task");
    assert_eq!(call.resource, None);
    let mut store = Store::new();
    let result = store
        .run(&call.name, call.arguments.clone())
        .map(|found| found.map(|(output, _)| output));
    let answer = rpc::answer(call, Outcome::from(result));
    assert_eq!(answer["id"], 5);
    assert_eq!(answer["result"]["isError"], true);
    assert!(
        answer["result"]["content"][0]["text"]
            .as_str()
            .expect("text")
            .contains("not found")
    );

    let unknown = rpc::answer(tool_call(6, "nope"), Outcome::Unknown);
    assert_eq!(unknown["error"]["code"], rpc::INVALID_PARAMS);
    assert_eq!(unknown["error"]["message"], "Unknown tool: nope.");
    let failed = rpc::answer(
        tool_call(7, "get_task"),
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
    let answer = rpc::answer(tool_call(1, "list_projects"), Outcome::from(result));
    assert_eq!(answer["result"]["isError"], false);
    assert!(answer["result"]["structuredContent"]["projects"].is_array());
    assert!(
        answer["result"]["content"][0]["text"]
            .as_str()
            .expect("text")
            .starts_with("Projects:")
    );
}

fn tool_call(id: i64, name: &str) -> Call {
    Call {
        id: json!(id),
        name: name.to_owned(),
        arguments: json!({}),
        resource: None,
    }
}

#[test]
fn resources_list_and_read_through_the_read_only_tools() {
    let listed = answered(rpc::handle(
        request(1, "resources/list", json!({})),
        Access::ReadOnly,
    ));
    let uris: Vec<&str> = listed["result"]["resources"]
        .as_array()
        .expect("resources")
        .iter()
        .filter_map(|resource| resource["uri"].as_str())
        .collect();
    assert_eq!(
        uris,
        ["taskies://today", "taskies://upcoming", "taskies://overdue"]
    );

    let step = rpc::handle(
        request(2, "resources/read", json!({ "uri": "taskies://today" })),
        Access::ReadOnly,
    );
    let Step::Call(call) = step else {
        panic!("expected a call, got {step:?}");
    };
    assert_eq!(call.name, "get_today");
    let mut store = Store::new();
    let result = store
        .run(&call.name, call.arguments.clone())
        .map(|found| found.map(|(output, _)| output));
    let read = rpc::answer(call, Outcome::from(result));
    let contents = read["result"]["contents"].as_array().expect("contents");
    assert_eq!(contents[0]["uri"], "taskies://today");
    assert_eq!(contents[0]["mimeType"], "text/plain");
    assert_eq!(contents[1]["mimeType"], "application/json");

    let missing = answered(rpc::handle(
        request(3, "resources/read", json!({ "uri": "taskies://nope" })),
        Access::Full,
    ));
    assert_eq!(missing["error"]["code"], rpc::NO_RESOURCE);
}

impl Store {
    fn has(&self, kind: &str, id: &str) -> bool {
        self.records
            .iter()
            .any(|record| record.kind == kind && record.id == id && record.data.is_some())
    }

    fn refused(&mut self, name: &str, arguments: Value) -> String {
        match self.run(name, arguments) {
            Err(error) => error.to_string(),
            Ok(_) => panic!("{name} should have been refused"),
        }
    }
}

#[test]
fn projects_sections_and_labels_are_managed_and_deletes_cascade() {
    let mut store = Store::new();
    let work = store.data("add_project", json!({ "name": "Work" }))["project"]["id"]
        .as_str()
        .expect("id")
        .to_owned();
    let child =
        store.data("add_project", json!({ "name": "Q1", "parentId": work }))["project"]["id"]
            .as_str()
            .expect("id")
            .to_owned();
    let renamed = store.data("update_project", json!({ "id": work, "name": "Job" }));
    assert_eq!(renamed["project"]["name"], "Job");
    assert!(
        !store
            .refused("update_project", json!({ "id": work, "parentId": child }))
            .is_empty()
    );
    let section = store.data(
        "add_section",
        json!({ "projectId": child, "name": "Later" }),
    )["section"]["id"]
        .as_str()
        .expect("id")
        .to_owned();
    store.data("update_section", json!({ "id": section, "name": "Soon" }));
    let task = store.data(
        "add_task",
        json!({ "text": "Plan @focus", "projectId": child, "sectionId": section }),
    )["task"]["id"]
        .as_str()
        .expect("id")
        .to_owned();
    store.data(
        "add_time_entry",
        json!({ "taskId": task, "start": "2026-12-04T08:00", "minutes": 30 }),
    );

    let label = store.data("add_label", json!({ "name": "errand" }))["label"]["id"]
        .as_str()
        .expect("id")
        .to_owned();
    assert!(
        store
            .refused("add_label", json!({ "name": "Errand" }))
            .contains("already exists")
    );
    store.data("update_task", json!({ "id": task, "labels": ["errand"] }));
    let removed = store.data("delete_label", json!({ "id": label }));
    assert_eq!(removed["changed"], json!([task]));
    assert!(!store.has("labels", &label));

    let inbox = store.refused("delete_project", json!({ "id": "inbox" }));
    assert!(inbox.contains("Inbox"));
    let deleted = store.data("delete_project", json!({ "id": work }));
    assert_eq!(deleted["deleted"]["projects"], json!([work, child]));
    assert_eq!(deleted["deleted"]["sections"], json!([section]));
    assert!(!store.has("tasks", &task));
    assert!(!store.has("projects", &child));
    let entries = store.data("list_time_entries", json!({}));
    assert_eq!(entries["entries"], json!([]));
}

#[test]
fn filters_timers_attachments_and_bulk_changes() {
    let mut store = Store::new();
    let filter =
        store.data("add_filter", json!({ "name": "Urgent", "query": "p1" }))["filter"]["id"]
            .as_str()
            .expect("id")
            .to_owned();
    store.data("update_filter", json!({ "id": filter, "favorite": true }));
    let listed = store.data("list_filters", json!({}));
    assert_eq!(listed["filters"][0]["favorite"], true);
    assert!(
        !store
            .refused("add_filter", json!({ "name": "Bad", "query": "((" }))
            .is_empty()
    );
    store.data("delete_filter", json!({ "id": filter }));
    assert!(!store.has("filters", &filter));
    assert!(
        store
            .records
            .iter()
            .any(|record| record.id == format!("filter:{filter}") && record.data.is_none())
    );

    let first = store.data("add_task", json!({ "text": "One" }))["task"]["id"]
        .as_str()
        .expect("id")
        .to_owned();
    let second = store.data("add_task", json!({ "text": "Two" }))["task"]["id"]
        .as_str()
        .expect("id")
        .to_owned();
    let started = store.data("start_timer", json!({ "taskId": first }));
    let running = started["changed"][0]["id"].as_str().expect("id").to_owned();
    // Starting another timer stops the first, as parallel timers are off.
    let switched = store.data("start_timer", json!({ "taskId": second }));
    assert_eq!(switched["changed"].as_array().expect("changed").len(), 2);
    let stopped = store.refused("stop_timer", json!({ "id": running }));
    assert!(!stopped.is_empty());

    store.records.push(record(
        "attachments",
        "file-1",
        json!({ "id": "file-1", "taskId": first, "name": "plan.pdf", "mimeType": "application/pdf", "size": 10, "sha256": "00", "createdAt": 1, "updatedAt": 1 }),
    ));
    let files = store.data("list_attachments", json!({ "taskId": first }));
    assert_eq!(files["attachments"][0]["name"], "plan.pdf");

    let bulk = store.data(
        "update_tasks",
        json!({ "ids": [first, second], "priority": 1, "reminders": [{ "kind": "atDue" }] }),
    );
    assert_eq!(bulk["updated"], json!([first, second]));
    let task = store.data("get_task", json!({ "id": second }));
    assert_eq!(task["task"]["priority"], 1);
    assert_eq!(task["task"]["reminders"], json!([{ "kind": "atDue" }]));
    assert!(
        store
            .refused(
                "update_tasks",
                json!({ "ids": [first, first], "priority": 2 })
            )
            .contains("more than once")
    );
    assert!(
        store
            .refused(
                "update_tasks",
                json!({ "ids": [first, "nope"], "priority": 2 })
            )
            .contains("not found")
    );
    let unchanged = store.data("get_task", json!({ "id": first }));
    assert_eq!(unchanged["task"]["priority"], 1);

    store.data("delete_task", json!({ "id": first }));
    assert!(!store.has("attachments", "file-1"));
}

#[test]
fn delete_tools_are_destructive_and_hidden_from_read_only_connections() {
    let listed = answered(rpc::handle(
        request(1, "tools/list", json!({})),
        Access::Full,
    ));
    for tool in listed["result"]["tools"].as_array().expect("tools") {
        let name = tool["name"].as_str().expect("name");
        assert_eq!(
            tool["annotations"]["destructiveHint"],
            name.starts_with("delete_"),
            "{name}"
        );
    }
    let reads = answered(rpc::handle(
        request(2, "tools/list", json!({})),
        Access::ReadOnly,
    ));
    let names: Vec<&str> = reads["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(names.contains(&"list_time_entries"));
    assert!(!names.iter().any(|name| name.starts_with("delete_")));
}
