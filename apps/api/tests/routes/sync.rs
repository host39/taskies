#[path = "paired.rs"]
mod paired;

use axum::http::StatusCode;
use serde_json::{Value, json};
use taskies_core::testing::e2ee::envelope;

use crate::helpers::testing::{
    app, call, create_managed_vault, paired_accounts, read_credentials_app, sign_up,
    sign_up_with_vault,
};

fn plain_label(id: &str, name: &str, updated_at: i64, base: Value) -> Value {
    json!({
        "kind": "labels",
        "id": id,
        "data": { "id": id, "name": name, "createdAt": 1, "updatedAt": updated_at },
        "updatedAt": updated_at,
        "base": base,
    })
}

fn label(id: &str, name: &str, updated_at: i64, base: Value) -> Value {
    let mut change = plain_label(id, name, updated_at, base);
    change["data"] = envelope("labels", id, &change["data"]);
    change
}

#[tokio::test]
async fn needs_a_signed_in_caller() {
    let app = app().await;
    for (method, uri) in [
        ("POST", "/api/v1/sync"),
        ("GET", "/api/v1/sync/status"),
        ("DELETE", "/api/v1/records"),
    ] {
        let response = call(&app, method, uri, None, Some(json!({}))).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{uri}");
        assert_eq!(response.body["code"], "UNAUTHORIZED");
        assert_eq!(response.headers["www-authenticate"], "Bearer");
        assert!(response.body["requestId"].is_string());
    }
}

#[tokio::test]
async fn read_credential_can_monitor_only_its_accounts_sync_status_until_revoked() {
    let app = read_credentials_app().await;
    let alice = sign_up_with_vault(&app, "alice").await;
    let bob = sign_up_with_vault(&app, "bob").await;
    for (session, changes) in [
        (&alice, vec![label("l1", "Alice", 10, Value::Null)]),
        (
            &bob,
            vec![
                label("l1", "Bob", 10, Value::Null),
                label("l2", "Bob's second label", 10, Value::Null),
            ],
        ),
    ] {
        let response = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(session),
            Some(json!({ "push": changes })),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(
            response.body["accepted"]
                .as_array()
                .expect("accepted")
                .len(),
            changes.len()
        );
    }

    let status_path = "/api/v1/sync/status";
    let expected = json!({ "data": { "seq": 1, "counts": { "labels": 1 } } });
    let existing = call(&app, "GET", status_path, Some(&alice), None).await;
    assert_eq!(existing.status, StatusCode::OK);
    assert_eq!(existing.body, expected);

    let issued = call(
        &app,
        "POST",
        "/api/auth/read-credentials",
        Some(&alice),
        Some(json!({ "name": "Sync monitor", "scopes": ["read"], "expiresInDays": 7 })),
    )
    .await;
    assert_eq!(issued.status, StatusCode::CREATED, "{}", issued.body);
    let credential = issued.body["data"]["token"].as_str().expect("credential");
    let session_ended = call(&app, "POST", "/api/auth/logout", Some(&alice), None).await;
    assert_eq!(session_ended.status, StatusCode::NO_CONTENT);
    let ended_status = call(&app, "GET", status_path, Some(&alice), None).await;
    assert_eq!(ended_status.status, StatusCode::UNAUTHORIZED);
    let status = call(&app, "GET", status_path, Some(credential), None).await;
    assert_eq!(status.status, StatusCode::OK);
    assert_eq!(status.body, expected);

    for (method, path, body) in [
        ("POST", status_path, Some(json!({}))),
        ("POST", "/api/v1/sync", Some(json!({}))),
        (
            "DELETE",
            "/api/v1/records",
            Some(json!({ "confirm": true })),
        ),
        ("GET", "/api/auth/vault", None),
        ("GET", "/api/auth/sharing/groups", None),
    ] {
        let denied = call(&app, method, path, Some(credential), body).await;
        assert_eq!(denied.status, StatusCode::UNAUTHORIZED, "{method} {path}");
    }
    let still_intact = call(&app, "GET", status_path, Some(credential), None).await;
    assert_eq!(still_intact.body, expected);

    let revoked = call(
        &app,
        "DELETE",
        "/api/auth/read-credentials/current",
        Some(credential),
        None,
    )
    .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT);
    let denied = call(&app, "GET", status_path, Some(credential), None).await;
    assert_eq!(denied.status, StatusCode::UNAUTHORIZED);
    assert_eq!(denied.body["code"], "UNAUTHORIZED");
    assert_eq!(denied.headers["www-authenticate"], "Bearer");
    assert!(denied.body["requestId"].is_string());
}

#[tokio::test]
async fn pushes_and_pulls_between_devices() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let home = label("l1", "Home", 10, Value::Null);
    let push = json!({ "cursor": 0, "push": [home] });
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(push)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(
        response.body,
        json!({
            "cursor": 1,
            "accepted": [{ "kind": "labels", "id": "l1", "seq": 1, "revived": false }],
            "rejected": [],
            "pull": [],
            "more": false,
            "shares": []
        })
    );

    // Another device: no cursor, no push.
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["cursor"], 1);
    assert_eq!(response.body["pull"][0]["kind"], "labels");
    assert_eq!(response.body["pull"][0]["data"], home["data"]);
    assert_eq!(response.body["pull"][0]["updatedAt"], 10);
}

#[tokio::test]
async fn answers_conflicts_and_invalid_changes_with_reasons() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let home = label("l1", "Home", 10, Value::Null);
    let first = json!({ "push": [home] });
    call(&app, "POST", "/api/v1/sync", Some(&token), Some(first)).await;

    let push = json!({ "cursor": 1, "push": [
        label("l1", "Old", 5, json!(0)),
        { "kind": "notes", "id": "n1", "data": null, "updatedAt": 1, "base": null },
    ] });
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(push)).await;
    assert_eq!(response.status, StatusCode::OK);
    let rejected = |id: &str| {
        response.body["rejected"]
            .as_array()
            .and_then(|items| items.iter().find(|item| item["id"] == id))
            .cloned()
            .expect("rejected")
    };
    let conflict = rejected("l1");
    assert_eq!(conflict["reason"], "conflict");
    assert_eq!(conflict["current"]["seq"], 1);
    assert_eq!(conflict["current"]["data"], home["data"]);
    let invalid = rejected("n1");
    assert_eq!(invalid["reason"], "invalid");
    assert_eq!(invalid["message"], "Unknown record kind 'notes'.");
    assert!(invalid.get("current").is_none());
}

#[tokio::test]
async fn keeps_each_user_to_their_own_records() {
    let app = app().await;
    let alice = sign_up_with_vault(&app, "alice").await;
    let bob = sign_up_with_vault(&app, "bob").await;
    let push = json!({ "push": [label("l1", "Home", 10, Value::Null)] });
    let saved = call(&app, "POST", "/api/v1/sync", Some(&alice), Some(push)).await;
    assert_eq!(saved.body["accepted"][0]["id"], "l1");
    let response = call(&app, "POST", "/api/v1/sync", Some(&bob), Some(json!({}))).await;
    assert_eq!(response.body["pull"], json!([]));
    assert_eq!(response.body["cursor"], 0);
}

#[tokio::test]
async fn refuses_too_many_changes_with_413() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let push: Vec<Value> = (0..=500)
        .map(|index| label(&format!("l{index}"), "x", 1, Value::Null))
        .collect();
    let body = json!({ "push": push });
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(body)).await;
    assert_eq!(response.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(response.body["code"], "TOO_MANY_CHANGES");
    assert_eq!(response.body["details"]["limit"], 500);
}

#[tokio::test]
async fn takes_a_push_over_two_megabytes() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let notes = "x".repeat(6 * 1024);
    let push: Vec<Value> = (0..400)
        .map(|index| {
            let id = format!("t{index}");
            let task = json!({
                "id": id, "projectId": "inbox", "title": "Notes", "notes": notes,
                "createdAt": 1, "updatedAt": 1
            });
            json!({
                "kind": "tasks", "id": id, "data": envelope("tasks", &id, &task),
                "updatedAt": 1, "base": null
            })
        })
        .collect();
    let body = json!({ "push": push });
    assert!(body.to_string().len() > 2 * 1024 * 1024);
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(
        response.body["accepted"].as_array().map(Vec::len),
        Some(400)
    );
    assert_eq!(response.body["rejected"], json!([]));
}

#[tokio::test]
async fn refuses_malformed_bodies_with_400() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let body = json!({ "push": [{ "kind": "labels" }] });
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(body)).await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    assert_eq!(response.body["code"], "VALIDATION_ERROR");
}

#[tokio::test]
async fn reports_status_and_clears_records() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let push = json!({ "push": [
        label("l1", "Home", 10, Value::Null),
        label("l2", "Work", 10, Value::Null),
    ] });
    call(&app, "POST", "/api/v1/sync", Some(&token), Some(push)).await;

    let response = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(
        response.body,
        json!({ "data": { "seq": 2, "counts": { "labels": 2 } } })
    );

    let refused = json!({ "confirm": false });
    let response = call(
        &app,
        "DELETE",
        "/api/v1/records",
        Some(&token),
        Some(refused),
    )
    .await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    assert_eq!(response.body["field"], "confirm");

    let confirm = json!({ "confirm": true });
    let response = call(
        &app,
        "DELETE",
        "/api/v1/records",
        Some(&token),
        Some(confirm),
    )
    .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT);
    let response = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(response.body, json!({ "data": { "seq": 0, "counts": {} } }));
}

#[tokio::test]
async fn the_vault_accepts_envelopes_and_plaintext_stays_unavailable() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let data = json!({ "id": "l2", "name": "Home", "createdAt": 1, "updatedAt": 1 });
    let sealed = envelope("labels", "l2", &data);
    let push = json!({ "push": [
        plain_label("l1", "Home", 1, Value::Null),
        { "kind": "labels", "id": "l2", "data": sealed,
          "updatedAt": 1, "base": null },
    ] });
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(push)).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["accepted"][0]["id"], "l2");
    assert_eq!(response.body["rejected"][0]["id"], "l1");
    assert_eq!(response.body["rejected"][0]["code"], "ENCRYPTION_REQUIRED");

    // The retired route must never allow replacing a stored encrypted record with plaintext.
    let plain = json!({ "push": [plain_label("l2", "Home", 1, response.body["accepted"][0]["seq"].clone())] });
    let route = "/api/v1/sync/plaintext";
    let response = call(&app, "POST", route, Some(&token), Some(plain)).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    let pull = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(pull.body["pull"][0]["data"], sealed);
}

#[tokio::test]
async fn no_record_can_be_stored_before_vault_setup() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let body = json!({ "push": [
        plain_label("l1", "Home", 1, Value::Null),
        label("l2", "Work", 1, Value::Null)
    ] });
    let result = call(&app, "POST", "/api/v1/sync", Some(&token), Some(body)).await;
    assert_eq!(result.status, StatusCode::OK);
    assert_eq!(result.body["accepted"], json!([]));
    assert_eq!(result.body["rejected"][0]["code"], "ENCRYPTION_REQUIRED");
    assert_eq!(result.body["rejected"][1]["code"], "ENCRYPTION_NOT_SET_UP");
    let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(status.body["data"], json!({ "seq": 0, "counts": {} }));
}

/// A record of every content kind, as the web store keeps it.
fn every_kind() -> Vec<(&'static str, &'static str, Value)> {
    let times = json!({ "createdAt": 1, "updatedAt": 1 });
    let with = |mut value: Value| {
        for (key, item) in times.as_object().expect("object") {
            value[key] = item.clone();
        }
        value
    };
    vec![
        (
            "projects",
            "p1",
            with(json!({ "id": "p1", "name": "Home" })),
        ),
        (
            "sections",
            "s1",
            with(json!({ "id": "s1", "projectId": "p1", "name": "Kitchen" })),
        ),
        (
            "labels",
            "l1",
            with(json!({ "id": "l1", "name": "errand" })),
        ),
        (
            "tasks",
            "t1",
            with(json!({ "id": "t1", "projectId": "p1", "title": "Buy milk" })),
        ),
        (
            "filters",
            "f1",
            with(json!({ "id": "f1", "name": "Soon", "query": "today" })),
        ),
        ("views", "today", json!({ "id": "today", "layout": "list" })),
        (
            "settings",
            "general",
            json!({ "id": "general", "theme": "dark" }),
        ),
        (
            "timeEntries",
            "e1",
            with(json!({ "id": "e1", "taskId": "t1", "startedAt": 1 })),
        ),
        (
            "attachments",
            "a1",
            with(json!({
                "id": "a1", "taskId": "t1", "name": "note.txt", "mimeType": "text/plain",
                "size": 1, "sha256": "a".repeat(64)
            })),
        ),
    ]
}

fn list_change(
    device: &taskies_client::records::Cache,
    kind: &str,
    id: &str,
    data: Value,
    updated_at: i64,
) -> Value {
    let put = taskies_tools::Put {
        kind: kind.into(),
        id: id.into(),
        data: Some(data),
        updated_at,
    };
    let mut changes = device
        .changes(&[put], &mut rsauth::vault::OsRandom)
        .expect("list changes");
    let row = changes.pop().expect("sealed record");
    taskies_crypto::parse_shared(&row["data"]).expect("list envelope");
    row
}

#[tokio::test]
async fn every_kind_requires_encryption_and_syncs_as_an_envelope() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let route = "/api/v1/sync";
    let records = every_kind();
    assert_eq!(records.len(), taskies_domain::sync::Kind::ALL.len());
    let change = |kind: &str, id: &str, data: &Value, updated_at: i64, base: Value| {
        json!({
            "kind": kind, "id": id, "data": data, "updatedAt": updated_at, "base": base
        })
    };
    let plain: Vec<_> = records
        .iter()
        .map(|(kind, id, data)| change(kind, id, data, 10, Value::Null))
        .collect();
    let body = json!({ "push": plain });
    let refused = call(&app, "POST", route, Some(&token), Some(body)).await;
    assert_eq!(refused.status, StatusCode::OK);
    assert_eq!(refused.body["accepted"], json!([]));
    let rejected = refused.body["rejected"].as_array().expect("rejected");
    assert_eq!(rejected.len(), records.len());
    for record in rejected {
        assert_eq!(record["reason"], "invalid");
        assert_eq!(record["code"], "ENCRYPTION_REQUIRED", "{record}");
    }

    let device = paired::device_for(&app, &token, "p1").await;
    let push: Vec<_> = records
        .iter()
        .map(|(kind, id, data)| match *kind {
            "projects" | "sections" | "tasks" => list_change(&device, kind, id, data.clone(), 10),
            _ => change(kind, id, &envelope(kind, id, data), 10, Value::Null),
        })
        .collect();
    let body = json!({ "push": push });
    let saved = call(&app, "POST", route, Some(&token), Some(body)).await;
    assert_eq!(saved.status, StatusCode::OK);
    assert_eq!(saved.body["rejected"], json!([]));
    assert_eq!(
        saved.body["accepted"].as_array().map(Vec::len),
        Some(records.len())
    );

    // A stale edit loses. Deleting the same task at the current revision succeeds.
    let task = push
        .iter()
        .find(|row| row["kind"] == "tasks")
        .expect("task");
    let stale = change("tasks", "t1", &task["data"], 5, json!(0));
    let body = json!({ "push": [stale] });
    let conflict = call(&app, "POST", route, Some(&token), Some(body)).await;
    assert_eq!(conflict.body["rejected"][0]["reason"], "conflict");
    let current = &conflict.body["rejected"][0]["current"];
    assert_eq!(current["data"], task["data"]);
    let delete = change("tasks", "t1", &Value::Null, 20, current["seq"].clone());
    let body = json!({ "cursor": saved.body["cursor"], "push": [delete] });
    let deleted = call(&app, "POST", route, Some(&token), Some(body)).await;
    assert_eq!(deleted.body["accepted"][0]["id"], "t1");

    let response = call(&app, "POST", route, Some(&token), Some(json!({}))).await;
    let pulled = response.body["pull"].as_array().expect("pull");
    assert_eq!(pulled.len(), records.len());
    for change in push {
        let record = pulled
            .iter()
            .find(|record| record["id"] == change["id"])
            .expect("record");
        assert_eq!(record["kind"], change["kind"]);
        if record["id"] == "t1" {
            assert!(record["data"].is_null());
        } else {
            assert_eq!(record["data"], change["data"]);
        }
    }
    let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    let counts = &status.body["data"]["counts"];
    assert_eq!(counts["tasks"], Value::Null, "the only task was deleted");
    for (kind, _, _) in records {
        if kind != "tasks" {
            assert_eq!(counts[kind], 1, "{kind}");
        }
    }
}

#[tokio::test]
async fn paired_title_cannot_modify_a_device_only_task_even_on_an_exact_base() {
    let (app, owner, other) = paired_accounts().await;
    let sync = "/api/v1/sync";
    let record = json!({
        "id":"exercise", "projectId":"health", "title":"Exercise", "createdAt":10, "updatedAt":10,
        "notes":"**Keep**", "thirdParty": { "keep": true },
        "links":[{"app":"milestones", "server":"https://plan.example", "id":"exercise"}]
    });
    let sealed = envelope("tasks", "exercise", &record);
    let body = json!({ "push": [{
        "kind": "tasks", "id":"exercise", "updatedAt":10, "data":sealed,
    }] });
    let seeded = call(&app, "POST", sync, Some(&owner), Some(body)).await;
    let base = seeded.body["accepted"][0]["seq"].clone();
    assert!(base.is_i64());
    let edit = json!({"pairedTitle":{"id":"exercise","base":base,"title":"Cycle","server":"https://plan.example","remoteId":"exercise"}});
    let mut mixed = edit.clone();
    mixed["cursor"] = json!(0);
    let response = call(&app, "POST", sync, Some(&owner), Some(mixed)).await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    assert_eq!(response.body["code"], "VALIDATION_ERROR");
    assert_eq!(
        response.body["error"],
        "Send a paired title edit by itself."
    );
    let missing = call(&app, "POST", sync, Some(&other), Some(edit.clone())).await;
    assert_eq!(missing.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(missing.body["code"], "TITLE_SYNC_UNAVAILABLE");
    create_managed_vault(&app, &other).await;
    let foreign = call(&app, "POST", sync, Some(&other), Some(edit.clone())).await;
    assert_eq!(foreign.status, StatusCode::NOT_FOUND);
    let mut wrong = edit.clone();
    wrong["pairedTitle"]["remoteId"] = json!("other");
    let wrong = call(&app, "POST", sync, Some(&owner), Some(wrong)).await;
    assert_eq!(wrong.status, StatusCode::UNPROCESSABLE_ENTITY);
    let refused = call(&app, "POST", sync, Some(&owner), Some(edit)).await;
    assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(refused.body["code"], "TITLE_SYNC_UNAVAILABLE");
    let pulled = call(&app, "POST", sync, Some(&owner), Some(json!({}))).await;
    assert_eq!(pulled.body["pull"][0]["seq"], base);
    assert_eq!(pulled.body["pull"][0]["data"], sealed);
}

#[tokio::test]
async fn an_oversized_plaintext_query_cannot_replace_the_encrypted_filter() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "filter_user").await;
    let route = "/api/v1/sync";
    let filter = |query: &str, updated_at: i64, base: Value| {
        json!({ "push": [{
            "kind": "filters", "id": "test-filter", "updatedAt": updated_at, "base": base,
            "data": {
                "id": "test-filter", "name": "Planning", "query": query,
                "createdAt": 1, "updatedAt": updated_at,
            },
        }] })
    };
    let mut body = filter("today", 1, Value::Null);
    let sealed = envelope("filters", "test-filter", &body["push"][0]["data"]);
    body["push"][0]["data"] = sealed.clone();
    let original = call(&app, "POST", route, Some(&token), Some(body)).await;
    assert_eq!(original.status, StatusCode::OK, "{}", original.body);
    let seq = original.body["accepted"][0]["seq"].clone();
    assert!(seq.is_number(), "{}", original.body);

    let query = format!("search: {}", "é".repeat(taskies_domain::filter::MAX_QUERY));
    let refused = call(
        &app,
        "POST",
        route,
        Some(&token),
        Some(filter(&query, 2, seq)),
    )
    .await;
    assert_eq!(refused.status, StatusCode::OK, "{}", refused.body);
    assert_eq!(refused.body["rejected"][0]["reason"], "invalid");
    assert!(
        refused.body["rejected"][0]["message"]
            .as_str()
            .expect("query error")
            .contains("query")
    );
    assert_eq!(refused.body["accepted"], json!([]));
    let pulled = call(&app, "POST", route, Some(&token), Some(json!({}))).await;
    assert_eq!(pulled.body["pull"][0]["data"], sealed);
}

#[tokio::test]
async fn project_retirement_checks_all_revisions_in_one_transaction() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    let path = "/api/v1/sync/retire";
    let device = paired::device_for(&app, &token, "work").await;
    let project = list_change(
        &device,
        "projects",
        "work",
        json!({"id":"work","name":"Work","createdAt":1,"updatedAt":1}),
        1,
    );
    let task = |title: &str, time: i64| {
        list_change(
            &device,
            "tasks",
            "call",
            json!({"id":"call","projectId":"work","title":title,"createdAt":1,"updatedAt":time}),
            time,
        )
    };
    let first = json!({"push":[project,task("Call",2)]});
    let created = call(&app, "POST", "/api/v1/sync", Some(&token), Some(first)).await;
    assert_eq!(
        created.body["accepted"].as_array().expect("accepted").len(),
        2
    );
    let retirement = |cursor: &Value, task_seq: &Value| {
        json!({"cursor":cursor,"push":[
            {"kind":"projects","id":"work","updatedAt":10,"base":created.body["accepted"][0]["seq"],"data":null},
            {"kind":"tasks","id":"call","updatedAt":10,"base":task_seq,"data":null}
        ]})
    };
    let updated = task("Call back", 3);
    let update = json!({"push":[updated]});
    let edited = call(&app, "POST", "/api/v1/sync", Some(&token), Some(update)).await;
    for cursor in [&created.body["cursor"], &edited.body["cursor"]] {
        let stale = retirement(cursor, &created.body["accepted"][1]["seq"]);
        let refused = call(&app, "POST", path, Some(&token), Some(stale)).await;
        assert_eq!(refused.status, StatusCode::OK, "{}", refused.body);
        assert_eq!(refused.body["accepted"], json!([]));
    }
    let intact = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(intact.body["pull"][0]["data"], project["data"]);
    assert_eq!(intact.body["pull"][1]["data"], updated["data"]);
    let latest = retirement(&edited.body["cursor"], &edited.body["accepted"][0]["seq"]);
    let other = sign_up_with_vault(&app, "other").await;
    let foreign = call(&app, "POST", path, Some(&other), Some(latest.clone())).await;
    assert_eq!(foreign.status, StatusCode::OK, "{}", foreign.body);
    assert_eq!(foreign.body["accepted"], json!([]));
    let intact = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(intact.body["pull"][0]["data"], project["data"]);
    assert_eq!(intact.body["pull"][1]["data"], updated["data"]);
    let retired = call(&app, "POST", path, Some(&token), Some(latest)).await;
    assert_eq!(
        retired.body["accepted"].as_array().expect("accepted").len(),
        2
    );
}
