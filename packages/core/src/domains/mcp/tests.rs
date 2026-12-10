use std::sync::Arc;

use serde_json::{Value, json};
use uuid::Uuid;

use crate::domains::mcp::McpService;
use crate::domains::sync::{Change, Kind, SyncService};
use crate::testing::{CountingIds, FixedClock, MemoryRecords};

struct Harness {
    mcp: McpService,
    sync: Arc<SyncService>,
    records: MemoryRecords,
}

fn user() -> Uuid {
    Uuid::from_u128(1)
}

fn now() -> i64 {
    "2026-12-04T10:00:00Z"
        .parse::<jiff::Timestamp>()
        .expect("time")
        .as_millisecond()
}

fn record(kind: &str, id: &str, data: Value) -> Change {
    Change {
        kind: kind.to_owned(),
        id: id.to_owned(),
        data: Some(data),
        updated_at: 1,
        base: None,
    }
}

async fn harness() -> Harness {
    let records = MemoryRecords::default();
    let sync = Arc::new(SyncService::new(Arc::new(records.clone())));
    let mcp = McpService::new(
        Arc::clone(&sync),
        Arc::new(FixedClock::new(now())),
        Arc::new(CountingIds::default()),
    );
    let seed = vec![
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
    ];
    sync.sync(user(), 0, seed).await.expect("seeded");
    Harness { mcp, sync, records }
}

impl Harness {
    async fn call(&self, name: &str, arguments: Value) -> Value {
        self.mcp
            .call(user(), name, arguments)
            .await
            .expect("tool ran")
            .expect("tool exists")
            .data
    }

    async fn fails(&self, name: &str, arguments: Value) -> String {
        self.mcp
            .call(user(), name, arguments)
            .await
            .expect_err("tool failed")
            .to_string()
    }

    async fn task(&self, id: &str) -> Value {
        self.call("get_task", json!({ "id": id })).await["task"].clone()
    }
}

#[tokio::test]
async fn lists_every_tool_with_an_object_schema() {
    let harness = harness().await;
    let tools = harness.mcp.tools();
    assert!(tools.len() >= 12);
    for tool in tools {
        assert_eq!(tool.schema["type"], "object", "{}", tool.name);
        assert!(!tool.description.is_empty());
    }
}

#[tokio::test]
async fn unknown_tools_are_not_found() {
    let harness = harness().await;
    let answer = harness
        .mcp
        .call(user(), "nope", json!({}))
        .await
        .expect("ok");
    assert!(answer.is_none());
}

#[tokio::test]
async fn lists_projects_and_labels() {
    let harness = harness().await;
    let projects = harness.call("list_projects", json!({})).await;
    assert_eq!(projects["projects"].as_array().expect("array").len(), 2);
    let labels = harness.call("list_labels", json!({})).await;
    assert_eq!(labels["labels"], json!([]));
}

#[tokio::test]
async fn quick_add_reads_project_label_priority_and_repeat() {
    let harness = harness().await;
    let added = harness
        .call(
            "add_task",
            json!({ "text": "Pay rent every month on the 1st #Home @bills p1" }),
        )
        .await;
    let task = &added["task"];
    assert_eq!(task["title"], "Pay rent");
    assert_eq!(task["projectId"], "home");
    assert_eq!(task["priority"], 1);
    assert_eq!(task["labelNames"], json!(["bills"]));
    assert!(
        task["recurrence"]["rule"]
            .as_str()
            .expect("rule")
            .contains("MONTHLY")
    );
    assert_eq!(task["due"]["date"], "2027-01-01");
    // The new label was written too.
    let labels = harness.call("list_labels", json!({})).await;
    assert_eq!(labels["labels"][0]["name"], "bills");
}

#[tokio::test]
async fn new_tasks_use_the_global_defaults() {
    let harness = harness().await;
    let settings = record(
        "settings",
        "settings",
        json!({ "id": "settings", "defaults": { "priority": 2 } }),
    );
    harness
        .sync
        .sync(user(), 0, vec![settings])
        .await
        .expect("settings");
    let added = harness
        .call("add_task", json!({ "text": "Water plants" }))
        .await;
    assert_eq!(added["task"]["priority"], 2);
    assert_eq!(added["task"]["projectId"], "inbox");
    let typed = harness
        .call(
            "add_task",
            json!({ "text": "Walk", "priority": 3, "due": "2026-12-05T09:30" }),
        )
        .await;
    assert_eq!(typed["task"]["priority"], 3);
    assert_eq!(typed["task"]["due"]["date"], "2026-12-05");
}

#[tokio::test]
async fn writes_get_a_seq_so_devices_pull_them() {
    let harness = harness().await;
    let before = harness.sync.status(user()).await.expect("status").seq;
    harness
        .call("add_task", json!({ "text": "Call mum" }))
        .await;
    let pulled = harness
        .sync
        .sync(user(), before, Vec::new())
        .await
        .expect("pull");
    assert_eq!(pulled.pull.len(), 1);
    assert_eq!(pulled.pull[0].kind.as_str(), "tasks");
}

#[tokio::test]
async fn completing_a_recurring_task_moves_it_and_never_deletes_it() {
    let harness = harness().await;
    let added = harness
        .call(
            "add_task",
            json!({ "text": "Pay rent every month on the 1st" }),
        )
        .await;
    let id = added["task"]["id"].as_str().expect("id").to_owned();
    let done = harness.call("complete_task", json!({ "id": id })).await;
    assert_eq!(done["rescheduled"]["date"], "2027-02-01");
    let task = harness.task(&id).await;
    assert_eq!(task["completed"], false);
    assert_eq!(task["completedAt"], Value::Null);
    assert_eq!(task["due"]["date"], "2027-02-01");
    let open = harness
        .call("search_tasks", json!({ "text": "rent" }))
        .await;
    assert_eq!(open["count"], 1);
}

#[tokio::test]
async fn completing_after_completion_counts_from_today() {
    let harness = harness().await;
    let added = harness
        .call(
            "add_task",
            json!({ "text": "Haircut", "due": "2026-11-01" }),
        )
        .await;
    let id = added["task"]["id"].as_str().expect("id").to_owned();
    harness
        .call(
            "update_task",
            json!({ "id": id, "recurrence": { "rule": "FREQ=WEEKLY;INTERVAL=4", "fromCompletion": true } }),
        )
        .await;
    let done = harness.call("complete_task", json!({ "id": id })).await;
    // Four weeks after the completion day (2026-12-04), not after the old due date.
    assert_eq!(done["rescheduled"]["date"], "2027-01-01");
}

#[tokio::test]
async fn forever_completes_a_recurring_task_for_good() {
    let harness = harness().await;
    let added = harness
        .call("add_task", json!({ "text": "Stretch every day" }))
        .await;
    let id = added["task"]["id"].as_str().expect("id").to_owned();
    harness
        .call("complete_task", json!({ "id": id, "forever": true }))
        .await;
    let task = harness.task(&id).await;
    assert_eq!(task["completed"], true);
    assert_eq!(task["recurrence"], Value::Null);
}

#[tokio::test]
async fn parents_complete_after_their_subtasks_and_reopen_with_them() {
    let harness = harness().await;
    let parent = harness.call("add_task", json!({ "text": "Trip" })).await;
    let parent_id = parent["task"]["id"].as_str().expect("id").to_owned();
    let child = harness
        .call(
            "add_task",
            json!({ "text": "Pack", "parentId": parent_id, "projectId": "home" }),
        )
        .await;
    let child_id = child["task"]["id"].as_str().expect("id").to_owned();
    // A subtask follows its parent's project.
    assert_eq!(child["task"]["projectId"], "inbox");
    let refused = harness
        .fails("complete_task", json!({ "id": parent_id }))
        .await;
    assert!(refused.contains("\"Pack\""), "{refused}");
    assert_eq!(harness.task(&parent_id).await["completed"], false);
    harness
        .call("complete_task", json!({ "id": child_id }))
        .await;
    harness
        .call("complete_task", json!({ "id": parent_id }))
        .await;
    assert_eq!(harness.task(&parent_id).await["completed"], true);
    harness.call("reopen_task", json!({ "id": child_id })).await;
    assert_eq!(harness.task(&parent_id).await["completed"], false);
    assert_eq!(harness.task(&child_id).await["completed"], false);
}

#[tokio::test]
async fn deleting_a_task_removes_its_subtree_as_tombstones() {
    let harness = harness().await;
    let parent = harness.call("add_task", json!({ "text": "Trip" })).await;
    let parent_id = parent["task"]["id"].as_str().expect("id").to_owned();
    harness
        .call("add_task", json!({ "text": "Pack", "parentId": parent_id }))
        .await;
    let file = json!({
        "id": "a1", "taskId": parent_id, "name": "map.png", "mimeType": "image/png", "size": 3,
        "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "createdAt": 1, "updatedAt": 1
    });
    harness
        .sync
        .write(user(), vec![record("attachments", "a1", file)])
        .await
        .expect("attached");
    let deleted = harness
        .call("delete_task", json!({ "id": parent_id }))
        .await;
    assert_eq!(deleted["deleted"].as_array().expect("ids").len(), 2);
    assert_eq!(harness.call("search_tasks", json!({})).await["count"], 0);
    let status = harness.sync.status(user()).await.expect("status");
    assert_eq!(
        status.counts.get(&Kind::Attachments),
        None,
        "attachments go too"
    );
    let error = harness.fails("get_task", json!({ "id": parent_id })).await;
    assert!(error.contains("not found"), "{error}");
}

#[tokio::test]
async fn update_changes_fields_clears_dates_and_moves() {
    let harness = harness().await;
    let added = harness
        .call("add_task", json!({ "text": "Draft", "due": "2026-12-05" }))
        .await;
    let id = added["task"]["id"].as_str().expect("id").to_owned();
    let updated = harness
        .call(
            "update_task",
            json!({ "id": id, "title": "Final", "due": null, "priority": 2, "projectId": "home", "labels": ["work"] }),
        )
        .await;
    let task = &updated["task"];
    assert_eq!(task["title"], "Final");
    assert_eq!(task["due"], Value::Null);
    assert_eq!(task["priority"], 2);
    assert_eq!(task["projectName"], "Home");
    assert_eq!(task["labelNames"], json!(["work"]));
}

#[tokio::test]
async fn search_uses_the_filter_language_and_text() {
    let harness = harness().await;
    harness
        .call(
            "add_task",
            json!({ "text": "Buy milk p1", "due": "2026-12-04" }),
        )
        .await;
    harness
        .call(
            "add_task",
            json!({ "text": "Buy bread", "due": "2026-12-20" }),
        )
        .await;
    let today = harness
        .call("search_tasks", json!({ "query": "today" }))
        .await;
    assert_eq!(today["count"], 1);
    let both = harness
        .call(
            "search_tasks",
            json!({ "query": "next 30 days", "text": "bread" }),
        )
        .await;
    assert_eq!(both["tasks"][0]["title"], "Buy bread");
    let error = harness
        .fails("search_tasks", json!({ "query": "p9 &" }))
        .await;
    assert!(error.contains("filter query is invalid"), "{error}");
}

#[tokio::test]
async fn today_upcoming_and_overdue_views() {
    let harness = harness().await;
    for (title, due) in [
        ("Late", "2026-12-01"),
        ("Now", "2026-12-04"),
        ("Soon", "2026-12-08"),
        ("Far", "2027-03-01"),
    ] {
        harness
            .call("add_task", json!({ "text": title, "due": due }))
            .await;
    }
    let titles = |value: &Value| -> Vec<String> {
        value["tasks"]
            .as_array()
            .expect("tasks")
            .iter()
            .map(|task| task["title"].as_str().expect("title").to_owned())
            .collect()
    };
    assert_eq!(
        titles(&harness.call("get_today", json!({})).await),
        ["Late", "Now"]
    );
    assert_eq!(
        titles(&harness.call("get_overdue", json!({})).await),
        ["Late"]
    );
    assert_eq!(
        titles(&harness.call("get_upcoming", json!({})).await),
        ["Now", "Soon"]
    );
}

#[tokio::test]
async fn offset_moves_today() {
    let harness = harness().await;
    harness
        .call("add_task", json!({ "text": "Report", "due": "2026-12-05" }))
        .await;
    // 10:00 UTC is already the 5th at UTC+14.
    let today = harness
        .call("get_today", json!({ "utcOffsetMinutes": 840 }))
        .await;
    assert_eq!(today["count"], 1);
}

#[tokio::test]
async fn users_only_reach_their_own_records() {
    let harness = harness().await;
    let added = harness.call("add_task", json!({ "text": "Private" })).await;
    let id = added["task"]["id"].as_str().expect("id").to_owned();
    let other = Uuid::from_u128(2);
    let error = harness
        .mcp
        .call(other, "get_task", json!({ "id": id }))
        .await
        .expect_err("not found");
    assert_eq!(error.code(), "ENTITY_NOT_FOUND");
    let delete = harness
        .mcp
        .call(other, "delete_task", json!({ "id": id }))
        .await;
    assert!(delete.is_err());
    assert!(harness.records.count() >= 3);
}

#[tokio::test]
async fn bad_arguments_say_what_is_wrong() {
    let harness = harness().await;
    let error = harness.fails("add_task", json!({})).await;
    assert!(error.contains("Invalid arguments"), "{error}");
    let error = harness
        .fails("add_task", json!({ "text": "x", "due": "tomorrow-ish" }))
        .await;
    assert!(error.contains("YYYY-MM-DD"), "{error}");
    let error = harness
        .fails("add_task", json!({ "text": "x", "projectId": "nope" }))
        .await;
    assert!(error.contains("projectId"), "{error}");
    let error = harness.fails("add_task", json!({ "text": "   " })).await;
    assert!(error.contains("title"), "{error}");
}

#[tokio::test]
async fn an_account_without_an_inbox_gets_one() {
    let records = MemoryRecords::default();
    let sync = Arc::new(SyncService::new(Arc::new(records)));
    let mcp = McpService::new(
        Arc::clone(&sync),
        Arc::new(FixedClock::new(now())),
        Arc::new(CountingIds::default()),
    );
    let added = mcp
        .call(user(), "add_task", json!({ "text": "First" }))
        .await
        .expect("ran")
        .expect("exists");
    assert_eq!(added.data["task"]["projectId"], "inbox");
    let status = sync.status(user()).await.expect("status");
    assert_eq!(
        status.counts.get(&crate::domains::sync::Kind::Projects),
        Some(&1)
    );
}

#[tokio::test]
async fn tools_refuse_users_with_encryption_on() {
    let harness = harness().await;
    let keyring = Change {
        kind: Kind::Keyring.as_str().to_owned(),
        id: "keyring".to_owned(),
        data: Some(crate::testing::e2ee::keyring(true, 1)),
        updated_at: 1,
        base: None,
    };
    harness.sync.write(user(), vec![keyring]).await.expect("on");
    for (tool, arguments) in [
        ("list_projects", json!({})),
        ("search_tasks", json!({ "text": "rent" })),
        ("add_task", json!({ "text": "Pay rent" })),
        ("get_today", json!({})),
    ] {
        let error = harness
            .mcp
            .call(user(), tool, arguments)
            .await
            .expect_err("refused");
        assert_eq!(error.code(), crate::domains::mcp::ENCRYPTED_CODE, "{tool}");
        assert_eq!(error.to_string(), crate::domains::mcp::ENCRYPTED, "{tool}");
    }
}

#[tokio::test]
async fn tools_work_again_once_encryption_is_off() {
    let harness = harness().await;
    let keyring = |enabled: bool, at: i64| Change {
        kind: Kind::Keyring.as_str().to_owned(),
        id: "keyring".to_owned(),
        data: Some(crate::testing::e2ee::keyring(enabled, at)),
        updated_at: at,
        base: None,
    };
    harness
        .sync
        .write(user(), vec![keyring(true, 1)])
        .await
        .expect("on");
    harness
        .sync
        .write(user(), vec![keyring(false, 2)])
        .await
        .expect("off");
    let projects = harness.call("list_projects", json!({})).await;
    assert!(projects.to_string().contains("Home"));
}

#[tokio::test]
async fn tools_refuse_users_with_a_vault() {
    let records = MemoryRecords::default();
    let vault = Arc::new(crate::testing::e2ee::FixedVault::default());
    vault.set(Some(crate::testing::e2ee::kid()));
    let sync = Arc::new(SyncService::new(Arc::new(records)).vaults(vault));
    let mcp = McpService::new(
        sync,
        Arc::new(FixedClock::new(now())),
        Arc::new(CountingIds::default()),
    );
    let error = mcp
        .call(user(), "list_projects", json!({}))
        .await
        .expect_err("refused");
    assert_eq!(error.code(), crate::domains::mcp::ENCRYPTED_CODE);
}
