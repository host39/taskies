use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::helpers::testing::{app, call, sign_up};

fn label(id: &str, name: &str, updated_at: i64, base: Value) -> Value {
    json!({
        "kind": "labels",
        "id": id,
        "data": { "id": id, "name": name, "createdAt": 1, "updatedAt": updated_at },
        "updatedAt": updated_at,
        "base": base,
    })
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
async fn pushes_and_pulls_between_devices() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let push = json!({ "cursor": 0, "push": [label("l1", "Home", 10, Value::Null)] });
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
    assert_eq!(response.body["pull"][0]["data"]["name"], "Home");
    assert_eq!(response.body["pull"][0]["updatedAt"], 10);
}

#[tokio::test]
async fn answers_conflicts_and_invalid_changes_with_reasons() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let first = json!({ "push": [label("l1", "Home", 10, Value::Null)] });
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
    assert_eq!(conflict["current"]["data"]["name"], "Home");
    let invalid = rejected("n1");
    assert_eq!(invalid["reason"], "invalid");
    assert_eq!(invalid["message"], "Unknown record kind 'notes'.");
    assert!(invalid.get("current").is_none());
}

#[tokio::test]
async fn keeps_each_user_to_their_own_records() {
    let app = app().await;
    let alice = sign_up(&app, "alice").await;
    let bob = sign_up(&app, "bob").await;
    let push = json!({ "push": [label("l1", "Home", 10, Value::Null)] });
    call(&app, "POST", "/api/v1/sync", Some(&alice), Some(push)).await;
    let response = call(&app, "POST", "/api/v1/sync", Some(&bob), Some(json!({}))).await;
    assert_eq!(response.body["pull"], json!([]));
    assert_eq!(response.body["cursor"], 0);
}

#[tokio::test]
async fn refuses_too_many_changes_with_413() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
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
    let token = sign_up(&app, "alice").await;
    let push: Vec<Value> = (0..400)
        .map(|index| label(&format!("l{index}"), &"x".repeat(6 * 1024), 1, Value::Null))
        .collect();
    let body = json!({ "push": push });
    assert!(body.to_string().len() > 2 * 1024 * 1024);
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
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
    let token = sign_up(&app, "alice").await;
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
async fn a_vault_turns_encryption_on() {
    use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
    use taskies_core::testing::e2ee::{envelope, kid};

    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let mut counter = 0u8;
    let mut source = |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(1);
            *byte = counter;
        }
    };
    // The key id of the test envelopes, so they match the vault.
    let keys = Keys::new(DataKey::new([9; 32]), Kid::new([7; 16]));
    let id = new_id(&mut source);
    let recovery = RecoveryKey::generate(&mut source);
    let slot = keys
        .recovery(&mut source, &id, "Recovery key", &recovery)
        .expect("slot");
    let vault = keys.create(vec![slot], 1).expect("vault");
    let body = serde_json::to_value(&vault).expect("json");
    let response = call(&app, "POST", "/api/auth/vault", Some(&token), Some(body)).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    assert_eq!(response.body["data"]["kid"], kid());

    let data = json!({ "id": "l2", "name": "Home", "createdAt": 1, "updatedAt": 1 });
    let push = json!({ "push": [
        label("l1", "Home", 1, Value::Null),
        { "kind": "labels", "id": "l2", "data": envelope("labels", "l2", &data),
          "updatedAt": 1, "base": null },
    ] });
    let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(push)).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["accepted"][0]["id"], "l2");
    assert_eq!(response.body["rejected"][0]["id"], "l1");
    assert_eq!(response.body["rejected"][0]["code"], "ENCRYPTION_REQUIRED");

    // Turning off: plaintext goes in through its own route while the vault still exists.
    let plain =
        json!({ "push": [label("l2", "Home", 1, response.body["accepted"][0]["seq"].clone())] });
    let route = "/api/v1/sync/plaintext";
    let response = call(&app, "POST", route, Some(&token), Some(plain)).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["accepted"][0]["id"], "l2");
    let pull = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(pull.body["pull"][0]["data"]["name"], "Home");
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
    ]
}

/// One sync script on a plain account and on an encrypted one (records as envelopes of the
/// account's vault key): every kind is accepted, pulled by another device, conflicts and
/// deletions behave alike, and each account's form of data is refused on the other.
#[tokio::test]
async fn every_kind_syncs_alike_with_and_without_encryption() {
    use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
    use taskies_core::testing::e2ee::envelope;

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

    let form = |encrypted: bool, kind: &str, id: &str, data: &Value| {
        if encrypted {
            envelope(kind, id, data)
        } else {
            data.clone()
        }
    };
    let change = |data: Value, kind: &str, id: &str, updated_at: i64, base: Value| json!({ "kind": kind, "id": id, "data": data, "updatedAt": updated_at, "base": base });
    let mut seen = Vec::new();
    for (token, encrypted) in [(&plain, false), (&sealed, true)] {
        let push: Vec<Value> = every_kind()
            .iter()
            .map(|(kind, id, data)| {
                change(form(encrypted, kind, id, data), kind, id, 10, Value::Null)
            })
            .collect();
        let response = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(token),
            Some(json!({ "push": push })),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(
            response.body["rejected"],
            json!([]),
            "encrypted {encrypted}"
        );
        assert_eq!(response.body["accepted"].as_array().map(Vec::len), Some(8));
        let cursor = response.body["cursor"].clone();

        // The other form is refused, each change alone.
        let (kind, id, data) = &every_kind()[3];
        let wrong = change(
            form(!encrypted, kind, id, data),
            kind,
            "t2",
            10,
            Value::Null,
        );
        let response = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(token),
            Some(json!({ "push": [wrong] })),
        )
        .await;
        assert_eq!(
            response.body["rejected"][0]["reason"], "invalid",
            "encrypted {encrypted}"
        );

        // A stale, older edit loses; a deletion with the right base wins.
        let stale = change(form(encrypted, kind, id, data), kind, id, 5, json!(0));
        let response = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(token),
            Some(json!({ "push": [stale] })),
        )
        .await;
        assert_eq!(response.body["rejected"][0]["reason"], "conflict");
        let base = response.body["rejected"][0]["current"]["seq"].clone();
        let delete = change(Value::Null, kind, id, 20, base);
        let response = call(
            &app,
            "POST",
            "/api/v1/sync",
            Some(token),
            Some(json!({ "cursor": cursor, "push": [delete] })),
        )
        .await;
        assert_eq!(
            response.body["accepted"][0]["id"], "t1",
            "encrypted {encrypted}"
        );

        // Another device pulls every record in the account's form, the deletion as null.
        let response = call(&app, "POST", "/api/v1/sync", Some(token), Some(json!({}))).await;
        let pulled = response.body["pull"].as_array().expect("pull").clone();
        assert_eq!(pulled.len(), 8);
        for record in &pulled {
            let data = &record["data"];
            if record["id"] == "t1" {
                assert!(data.is_null());
            } else {
                assert_eq!(data["sealed"].is_string(), encrypted, "{record}");
            }
        }
        let status = call(&app, "GET", "/api/v1/sync/status", Some(token), None).await;
        seen.push(status.body["data"]["counts"].clone());
    }
    assert_eq!(seen[0], seen[1]);
    assert_eq!(seen[0]["tasks"], Value::Null, "the only task was deleted");
    assert_eq!(seen[0]["projects"], 1);
}

#[tokio::test]
async fn paired_title_updates_only_the_selected_task_on_an_exact_base() {
    let app = app().await;
    let owner = sign_up(&app, "owner").await;
    let other = sign_up(&app, "other").await;
    let sync = "/api/v1/sync";
    let record = json!({
        "id":"exercise", "projectId":"health", "title":"Exercise", "createdAt":10, "updatedAt":10,
        "notes":"**Keep**", "thirdParty": { "keep": true },
        "links":[{"app":"milestones", "server":"https://plan.example", "id":"exercise"}]
    });
    let seeded = call(
        &app,
        "POST",
        sync,
        Some(&owner),
        Some(json!({ "push": [{
        "kind": "tasks", "id":"exercise", "updatedAt":10, "data":record,
    }] })),
    )
    .await;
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
    let foreign = call(&app, "POST", sync, Some(&other), Some(edit.clone())).await;
    assert_eq!(foreign.status, StatusCode::NOT_FOUND);
    let mut wrong = edit.clone();
    wrong["pairedTitle"]["remoteId"] = json!("other");
    let wrong = call(&app, "POST", sync, Some(&owner), Some(wrong)).await;
    assert_eq!(wrong.status, StatusCode::UNPROCESSABLE_ENTITY);
    let first = call(&app, "POST", sync, Some(&owner), Some(edit.clone())).await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    assert_eq!(first.body["accepted"][0]["id"], "exercise");
    let stale = call(&app, "POST", sync, Some(&owner), Some(edit)).await;
    assert_eq!(stale.body["rejected"][0]["reason"], "conflict");
    let current = &stale.body["rejected"][0]["current"]["data"];
    assert_eq!(current["title"], "Cycle");
    assert_eq!(current["notes"], record["notes"]);
    assert_eq!(current["thirdParty"], record["thirdParty"]);
    assert_eq!(current["links"], record["links"]);
}

#[tokio::test]
async fn sync_keeps_the_saved_filter_when_a_query_exceeds_the_limit() {
    let app = app().await;
    let token = sign_up(&app, "filter_user").await;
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
    let original = call(
        &app,
        "POST",
        route,
        Some(&token),
        Some(filter("today", 1, Value::Null)),
    )
    .await;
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
    assert_eq!(refused.body["accepted"], json!([]));
    let pulled = call(&app, "POST", route, Some(&token), Some(json!({}))).await;
    assert_eq!(pulled.body["pull"][0]["data"]["query"], "today");
}

#[tokio::test]
async fn project_retirement_checks_all_revisions_in_one_transaction() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let path = "/api/v1/sync/retire";
    let project = json!({
        "kind":"projects", "id":"work", "updatedAt":1,
        "data":{"id":"work","name":"Work","createdAt":1,"updatedAt":1}
    });
    let task = |title: &str, time: i64| {
        json!({
            "kind":"tasks", "id":"call", "updatedAt":time,
            "data":{"id":"call","projectId":"work","title":title,"createdAt":1,"updatedAt":time}
        })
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
    let update = json!({"push":[task("Call back",3)]});
    let edited = call(&app, "POST", "/api/v1/sync", Some(&token), Some(update)).await;
    for cursor in [&created.body["cursor"], &edited.body["cursor"]] {
        let stale = retirement(cursor, &created.body["accepted"][1]["seq"]);
        let refused = call(&app, "POST", path, Some(&token), Some(stale)).await;
        assert_eq!(refused.status, StatusCode::OK, "{}", refused.body);
        assert_eq!(refused.body["accepted"], json!([]));
    }
    let intact = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    assert_eq!(intact.body["pull"][0]["data"]["name"], "Work");
    assert_eq!(intact.body["pull"][1]["data"]["title"], "Call back");
    let latest = retirement(&edited.body["cursor"], &edited.body["accepted"][0]["seq"]);
    let retired = call(&app, "POST", path, Some(&token), Some(latest)).await;
    assert_eq!(
        retired.body["accepted"].as_array().expect("accepted").len(),
        2
    );
}
