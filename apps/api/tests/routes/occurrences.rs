use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use crate::helpers::testing::{app, call, sign_up};

#[tokio::test]
async fn paired_occurrence_route_returns_accepted_and_current_receipts() {
    let app = app().await;
    let owner = sign_up(&app, "owner").await;
    let other = sign_up(&app, "other").await;
    let path = "/api/v1/tasks/exercise/occurrence";
    let seeded = call(&app, "POST", "/api/v1/sync", Some(&owner), Some(json!({ "push": [{
        "kind": "tasks", "id":"exercise", "updatedAt":10, "data":{
            "id":"exercise", "projectId":"health", "title":"Exercise", "createdAt":10, "updatedAt":10,
            "due":{"date":"2026-12-20", "time":null}, "recurrence":{"rule":"FREQ=DAILY", "fromCompletion":false},
            "links":[{"app":"milestones", "server":"https://plan.example", "id":"exercise"}]
        }
    }] }))).await;
    let base = seeded.body["accepted"][0]["seq"].clone();
    assert!(base.is_i64());
    let pending = json!({"id":Uuid::new_v4(),"base":base,"local":"2026-12-20T08:30:00"});
    let anonymous = call(&app, "POST", path, None, Some(pending.clone())).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    let foreign = call(&app, "POST", path, Some(&other), Some(pending.clone())).await;
    assert_eq!(foreign.status, StatusCode::NOT_FOUND);
    let first = call(&app, "POST", path, Some(&owner), Some(pending.clone())).await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    assert_eq!(
        first.body["summary"]["nextOccurrence"]["date"],
        "2026-12-21"
    );
    assert_eq!(first.body["summary"]["total"], 1);
    let duplicate = call(&app, "POST", path, Some(&owner), Some(pending)).await;
    assert_eq!(duplicate.body, first.body);
    let fetched = call(&app, "GET", path, Some(&owner), None).await;
    assert_eq!(fetched.body, first.body);
}
