//! Server backup routes (`docs/backup.md`, "Server Backups"), mounted under `/api` behind
//! rsauth's guard. Every call works on the caller's own backups only.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use taskies_contracts::{
    BackupInfo, BackupOverview, BackupPreview, BackupSettings, DetailsResponse, ErrorResponse,
    RestoreRequest, RestoreResult,
};
use taskies_core::{Clock, DomainError, Overview, Restored, Settings, Snapshot};
use taskies_middleware::{Caller, HttpError, JsonBody};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::config::AppState;
use crate::helpers::system::SystemClock;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(overview, back_up))
        .routes(routes!(configure))
        .routes(routes!(preview))
        .routes(routes!(restore))
}

/// Settings, schedule state, and the caller's backups, newest first.
#[utoipa::path(
    get,
    path = "/v1/backups",
    tag = "backups",
    security(("bearerAuth" = [])),
    responses(
        (status = OK, description = "Backup settings and backups", body = DetailsResponse<BackupOverview>),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
    )
)]
pub async fn overview(
    State(state): State<AppState>,
    caller: Caller,
) -> Result<Json<DetailsResponse<BackupOverview>>, HttpError> {
    let overview = state.backups.overview(caller.user_id).await?;
    Ok(Json(DetailsResponse {
        data: to_overview(state.backups.enabled(), overview),
    }))
}

/// Saves the schedule and retention count, and plans the next scheduled backup.
#[utoipa::path(
    put,
    path = "/v1/backups/settings",
    tag = "backups",
    security(("bearerAuth" = [])),
    request_body = BackupSettings,
    responses(
        (status = OK, description = "Saved; the new overview", body = DetailsResponse<BackupOverview>),
        (status = BAD_REQUEST, description = "An invalid setting (`VALIDATION_ERROR`, `field`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = SERVICE_UNAVAILABLE, description = "Server backups are off (`BACKUPS_OFF`)", body = ErrorResponse),
    )
)]
pub async fn configure(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(body): JsonBody<BackupSettings>,
) -> Result<Json<DetailsResponse<BackupOverview>>, HttpError> {
    let settings = to_settings(body)?;
    state
        .backups
        .configure(caller.user_id, settings, SystemClock.now())
        .await?;
    overview(State(state), caller).await
}

/// "Back up now": takes a backup of the caller's data at once. Rate limited.
#[utoipa::path(
    post,
    path = "/v1/backups",
    tag = "backups",
    security(("bearerAuth" = [])),
    responses(
        (status = CREATED, description = "The new backup", body = DetailsResponse<BackupInfo>),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = TOO_MANY_REQUESTS, description = "Another backup was taken a moment ago (`BACKUP_RATE_LIMITED`)", body = ErrorResponse),
        (status = SERVICE_UNAVAILABLE, description = "Server backups are off (`BACKUPS_OFF`)", body = ErrorResponse),
    )
)]
pub async fn back_up(
    State(state): State<AppState>,
    caller: Caller,
) -> Result<(StatusCode, Json<DetailsResponse<BackupInfo>>), HttpError> {
    let snapshot = state
        .backups
        .run(caller.user_id, SystemClock.now())
        .await
        .inspect_err(|error| log(caller.user_id, error))?;
    tracing::info!(user_id = %caller.user_id, backup = %snapshot.id, "api.backups.taken");
    Ok((
        StatusCode::CREATED,
        Json(DetailsResponse {
            data: to_info(snapshot),
        }),
    ))
}

/// What restoring a backup would bring back, compared with now.
#[utoipa::path(
    get,
    path = "/v1/backups/{id}/preview",
    tag = "backups",
    security(("bearerAuth" = [])),
    params(("id" = String, Path, description = "The backup's id")),
    responses(
        (status = OK, description = "Counts then and now", body = DetailsResponse<BackupPreview>),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such backup (`ENTITY_NOT_FOUND`)", body = ErrorResponse),
    )
)]
pub async fn preview(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<String>,
) -> Result<Json<DetailsResponse<BackupPreview>>, HttpError> {
    let preview = state.backups.preview(caller.user_id, parse(&id)?).await?;
    Ok(Json(DetailsResponse {
        data: BackupPreview {
            backup: to_info(preview.snapshot),
            current: preview.current,
            key_changed: preview.key_changed,
        },
    }))
}

/// Returns the caller's data to exactly the backup's version (replace, not merge), in one
/// transaction. The current state is backed up first; restoring that backup undoes this.
#[utoipa::path(
    post,
    path = "/v1/backups/{id}/restore",
    tag = "backups",
    security(("bearerAuth" = [])),
    params(("id" = String, Path, description = "The backup's id")),
    request_body = RestoreRequest,
    responses(
        (status = OK, description = "Restored", body = DetailsResponse<RestoreResult>),
        (status = BAD_REQUEST, description = "`confirm` is not `true` (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = NOT_FOUND, description = "No such backup (`ENTITY_NOT_FOUND`)", body = ErrorResponse),
        (status = SERVICE_UNAVAILABLE, description = "Server backups are off (`BACKUPS_OFF`)", body = ErrorResponse),
    )
)]
pub async fn restore(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<String>,
    JsonBody(body): JsonBody<RestoreRequest>,
) -> Result<Json<DetailsResponse<RestoreResult>>, HttpError> {
    if !body.confirm {
        return Err(DomainError::validation(
            "Confirm the restore: it replaces this account's data.",
        )
        .with_field("confirm")
        .into());
    }
    let id = parse(&id)?;
    let restored = state
        .backups
        .restore(caller.user_id, id, SystemClock.now())
        .await
        .inspect_err(|error| log(caller.user_id, error))?;
    tracing::info!(
        user_id = %caller.user_id,
        backup = %id,
        written = restored.written,
        deleted = restored.deleted,
        "api.backups.restored"
    );
    Ok(Json(DetailsResponse {
        data: to_result(restored),
    }))
}

fn log(user: Uuid, error: &DomainError) {
    if matches!(error, DomainError::Internal { .. }) {
        tracing::error!(user_id = %user, error = %error, "api.backups.failed");
    }
}

fn parse(id: &str) -> Result<Uuid, HttpError> {
    Uuid::parse_str(id).map_err(|_| DomainError::not_found("Backup", id).into())
}

fn to_settings(body: BackupSettings) -> Result<Settings, HttpError> {
    let schedule = body.schedule.parse().map_err(|_| {
        DomainError::validation("The schedule must be off, daily, or weekly.")
            .with_field("schedule")
    })?;
    Ok(Settings {
        schedule,
        minute: body.minute,
        weekday: body.weekday,
        zone: body.zone,
        keep: body.keep,
    })
}

pub(crate) fn to_info(snapshot: Snapshot) -> BackupInfo {
    BackupInfo {
        id: snapshot.id.to_string(),
        created_at: snapshot.created_at,
        size: snapshot.size,
        counts: snapshot.counts,
        trigger: snapshot.trigger.to_string(),
        encrypted: snapshot.kid.is_some(),
    }
}

fn to_overview(enabled: bool, overview: Overview) -> BackupOverview {
    let settings = overview.state.settings;
    BackupOverview {
        enabled,
        settings: BackupSettings {
            schedule: settings.schedule.as_str().to_owned(),
            minute: settings.minute,
            weekday: settings.weekday,
            zone: settings.zone,
            keep: settings.keep,
        },
        next_at: overview.state.next_at,
        failed_at: overview.state.failed_at,
        error: overview.state.error,
        max_keep: overview.limits.keep,
        backups: overview.snapshots.into_iter().map(to_info).collect(),
    }
}

fn to_result(restored: Restored) -> RestoreResult {
    RestoreResult {
        undo: to_info(restored.undo),
        written: restored.written,
        deleted: restored.deleted,
    }
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use serde_json::{Value, json};

    use super::*;
    use crate::config::BackupConfig;
    use crate::helpers::testing::{app, app_with, call, config, sign_up};

    fn label(id: &str, name: &str, updated_at: i64) -> Value {
        json!({
            "kind": "labels",
            "id": id,
            "data": { "id": id, "name": name, "color": "red", "order": 0.0, "createdAt": 1, "updatedAt": updated_at },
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
        let token = sign_up(&app, "ada").await;
        push(&app, &token, label("l1", "Home", 1)).await;

        let overview = call(&app, "GET", "/api/v1/backups", Some(&token), None).await;
        assert_eq!(overview.status, StatusCode::OK, "{}", overview.body);
        assert_eq!(overview.body["data"]["enabled"], json!(true));
        assert_eq!(overview.body["data"]["settings"]["schedule"], json!("off"));
        assert_eq!(overview.body["data"]["backups"], json!([]));

        let taken = call(&app, "POST", "/api/v1/backups", Some(&token), None).await;
        assert_eq!(taken.status, StatusCode::CREATED, "{}", taken.body);
        assert_eq!(taken.body["data"]["counts"]["labels"], json!(1));
        assert_eq!(taken.body["data"]["trigger"], json!("manual"));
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

        let status = call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await;
        assert_eq!(
            status.body["data"]["counts"]["labels"],
            json!(1),
            "{}",
            status.body
        );

        // Another account sees none of these backups.
        let other = sign_up(&app, "bob").await;
        let theirs = call(
            &app,
            "GET",
            &format!("/api/v1/backups/{id}/preview"),
            Some(&other),
            None,
        )
        .await;
        assert_eq!(theirs.status, StatusCode::NOT_FOUND, "{}", theirs.body);
    }

    #[tokio::test]
    async fn saves_settings_and_plans_the_next_run() {
        let app = app().await;
        let token = sign_up(&app, "ada").await;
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
}
