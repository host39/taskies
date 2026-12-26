use axum::http::StatusCode;
use serde_json::json;
use taskies_core::testing::e2ee::envelope;
use uuid::Uuid;

use crate::helpers::testing::{call, create_managed_vault, paired_accounts};

#[tokio::test]
async fn paired_occurrences_cannot_read_or_change_a_device_only_task() {
    let (app, owner, other) = paired_accounts().await;
    let path = "/api/v1/tasks/exercise/occurrence";
    let record = json!({
        "id":"exercise", "projectId":"health", "title":"Exercise", "createdAt":10, "updatedAt":10,
        "due":{"date":"2026-12-20", "time":null}, "recurrence":{"rule":"FREQ=DAILY", "fromCompletion":false},
        "links":[{"app":"milestones", "server":"https://plan.example", "id":"exercise"}]
    });
    let sealed = envelope("tasks", "exercise", &record);
    let body = json!({ "push": [{
        "kind": "tasks", "id":"exercise", "updatedAt":10, "data": sealed
    }] });
    let seeded = call(&app, "POST", "/api/v1/sync", Some(&owner), Some(body)).await;
    let base = seeded.body["accepted"][0]["seq"].clone();
    assert!(base.is_i64());
    let pending = json!({"id":Uuid::new_v4(),"base":base,"local":"2026-12-20T08:30:00"});
    let anonymous = call(&app, "POST", path, None, Some(pending.clone())).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    let missing = call(&app, "POST", path, Some(&other), Some(pending.clone())).await;
    assert_eq!(missing.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(missing.body["code"], "OCCURRENCE_UNAVAILABLE");
    create_managed_vault(&app, &other).await;
    let foreign = call(&app, "POST", path, Some(&other), Some(pending.clone())).await;
    assert_eq!(foreign.status, StatusCode::NOT_FOUND);
    for (method, body) in [
        ("POST", Some(pending.clone())),
        ("POST", Some(pending)),
        ("GET", None),
    ] {
        let response = call(&app, method, path, Some(&owner), body).await;
        assert_eq!(response.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(response.body["code"], "OCCURRENCE_UNAVAILABLE");
    }
    let pulled = call(&app, "POST", "/api/v1/sync", Some(&owner), Some(json!({}))).await;
    assert_eq!(pulled.body["pull"][0]["seq"], base);
    assert_eq!(pulled.body["pull"][0]["data"], sealed);
}
