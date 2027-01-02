use axum::Router;
use serde_json::{Value, json};
use taskies_core::testing::e2ee::envelope;

use super::*;
use crate::config::BackupConfig;
use crate::helpers::testing::{app, app_with, call, config, sign_up, sign_up_with_vault};

fn label(id: &str, name: &str, updated_at: i64) -> Value {
    json!({
        "kind": "labels",
        "id": id,
        "data": envelope("labels", id, &json!({
            "id": id, "name": name, "color": "red", "order": 0.0, "createdAt": 1, "updatedAt": updated_at
        })),
        "updatedAt": updated_at,
        "base": null,
    })
}

async fn push(app: &Router, token: &str, change: Value) {
    let body = json!({ "push": [change] });
    let response = call(app, "POST", "/api/v1/sync", Some(token), Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(response.body["rejected"], json!([]), "{}", response.body);
}

#[tokio::test]
async fn backs_up_previews_and_restores() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "ada").await;
    let home = label("l1", "Home", 1);
    push(&app, &token, home.clone()).await;

    let overview = call(&app, "GET", "/api/v1/backups", Some(&token), None).await;
    assert_eq!(overview.status, StatusCode::OK, "{}", overview.body);
    assert_eq!(overview.body["data"]["enabled"], json!(true));
    assert_eq!(overview.body["data"]["settings"]["schedule"], json!("off"));
    assert_eq!(overview.body["data"]["backups"], json!([]));

    let mut settings = overview.body["data"]["settings"].clone();
    settings["keep"] = json!(1);
    let saved = call(
        &app,
        "PUT",
        "/api/v1/backups/settings",
        Some(&token),
        Some(settings),
    )
    .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);

    let taken = call(&app, "POST", "/api/v1/backups", Some(&token), None).await;
    assert_eq!(taken.status, StatusCode::CREATED, "{}", taken.body);
    assert_eq!(taken.body["data"]["counts"]["labels"], json!(1));
    assert_eq!(taken.body["data"]["trigger"], json!("manual"));
    assert_eq!(taken.body["data"]["encrypted"], true);
    let id = taken.body["data"]["id"].as_str().expect("id").to_owned();

    let again = call(&app, "POST", "/api/v1/backups", Some(&token), None).await;
    assert_eq!(
        again.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        again.body
    );
    assert_eq!(again.body["code"], json!("BACKUP_RATE_LIMITED"));

    push(&app, &token, label("l2", "Work", 2)).await;
    let uri = format!("/api/v1/backups/{id}/preview");
    let preview = call(&app, "GET", &uri, Some(&token), None).await;
    assert_eq!(preview.status, StatusCode::OK, "{}", preview.body);
    assert_eq!(preview.body["data"]["current"]["labels"], json!(2));
    assert_eq!(preview.body["data"]["keyChanged"], json!(false));

    let uri = format!("/api/v1/backups/{id}/restore");
    let refused = call(
        &app,
        "POST",
        &uri,
        Some(&token),
        Some(json!({ "confirm": false })),
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.body);
    let restored = call(
        &app,
        "POST",
        &uri,
        Some(&token),
        Some(json!({ "confirm": true })),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{}", restored.body);
    assert_eq!(restored.body["data"]["deleted"], json!(1));
    assert_eq!(restored.body["data"]["undo"]["trigger"], json!("restore"));
    assert_eq!(restored.body["data"]["undo"]["encrypted"], true);

    let undo = restored.body["data"]["undo"]["id"]
        .as_str()
        .expect("undo id");
    for (backup, count) in [(id.as_str(), 1), (undo, 2)] {
        let preview = call(
            &app,
            "GET",
            &format!("/api/v1/backups/{backup}/preview"),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(preview.status, StatusCode::OK, "{}", preview.body);
        assert_eq!(
            preview.body["data"]["backup"]["counts"]["labels"],
            json!(count)
        );
    }

    let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(
        status.body["data"]["counts"]["labels"],
        json!(1),
        "{}",
        status.body
    );

    let pulled = call(&app, "POST", "/api/v1/sync", Some(&token), Some(json!({}))).await;
    let restored = pulled.body["pull"]
        .as_array()
        .expect("pull")
        .iter()
        .find(|record| record["id"] == "l1")
        .expect("restored label");
    assert_eq!(restored["data"], home["data"]);

    // Another account sees none of these backups.
    let other = sign_up_with_vault(&app, "bob").await;
    let theirs = call(
        &app,
        "GET",
        &format!("/api/v1/backups/{id}/preview"),
        Some(&other),
        None,
    )
    .await;
    assert_eq!(theirs.status, StatusCode::NOT_FOUND, "{}", theirs.body);
    let other_label = label("other-label", "Other account", 3);
    push(&app, &other, other_label.clone()).await;
    let denied = call(
        &app,
        "POST",
        &format!("/api/v1/backups/{id}/restore"),
        Some(&other),
        Some(json!({ "confirm": true })),
    )
    .await;
    assert_eq!(denied.status, StatusCode::NOT_FOUND, "{}", denied.body);
    let unchanged = call(&app, "POST", "/api/v1/sync", Some(&other), Some(json!({}))).await;
    assert_eq!(unchanged.body["pull"].as_array().expect("records").len(), 1);
    assert_eq!(unchanged.body["pull"][0]["data"], other_label["data"]);

    let undone = call(
        &app,
        "POST",
        &format!("/api/v1/backups/{undo}/restore"),
        Some(&token),
        Some(json!({ "confirm": true })),
    )
    .await;
    assert_eq!(undone.status, StatusCode::OK, "{}", undone.body);
    let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
    assert_eq!(status.body["data"]["counts"]["labels"], json!(2));
}

#[tokio::test]
async fn saves_settings_and_plans_the_next_run() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "ada").await;
    let settings = json!({ "schedule": "daily", "minute": 150, "weekday": 0, "zone": "Asia/Kolkata", "keep": 5 });
    let saved = call(
        &app,
        "PUT",
        "/api/v1/backups/settings",
        Some(&token),
        Some(settings.clone()),
    )
    .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.body);
    assert_eq!(saved.body["data"]["settings"], settings);
    assert!(saved.body["data"]["nextAt"].is_number(), "{}", saved.body);

    let mut bad = settings;
    bad["zone"] = json!("Nowhere/City");
    let refused = call(
        &app,
        "PUT",
        "/api/v1/backups/settings",
        Some(&token),
        Some(bad),
    )
    .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.body);
    assert_eq!(refused.body["field"], json!("zone"));
}

#[tokio::test]
async fn off_without_a_key() {
    let app = app_with(crate::AppConfig {
        backups: BackupConfig::default(),
        ..config()
    })
    .await;
    let token = sign_up(&app, "ada").await;
    let overview = call(&app, "GET", "/api/v1/backups", Some(&token), None).await;
    assert_eq!(overview.body["data"]["enabled"], json!(false));
    let taken = call(&app, "POST", "/api/v1/backups", Some(&token), None).await;
    assert_eq!(
        taken.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{}",
        taken.body
    );
    assert_eq!(taken.body["code"], json!("BACKUPS_OFF"));
    let anonymous = call(&app, "GET", "/api/v1/backups", None, None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn backups_require_an_authenticated_account_with_a_vault() {
    let app = app().await;
    let path = "/api/v1/backups";
    assert_eq!(
        call(&app, "POST", path, None, None).await.status,
        StatusCode::UNAUTHORIZED
    );
    let token = sign_up(&app, "ada").await;
    let refused = call(&app, "POST", path, Some(&token), None).await;
    assert_eq!(
        refused.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        refused.body
    );
    assert_eq!(refused.body["code"], "BACKUP_ENCRYPTION_PENDING");
    let retired = call(
        &app,
        "DELETE",
        "/api/v1/backups/readable",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(retired.status, StatusCode::NOT_FOUND);
}
