//! Server backup routes (`docs/backup.md`, "Server Backups"), mounted under `/api` behind
//! rsauth's guard. Every call works on the caller's own backups only.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use taskies_contracts::{
    BackupInfo, BackupOverview, BackupPreview, BackupSettings, DetailsResponse, ErrorResponse,
    RestoreRequest, RestoreResult,
};
use taskies_core::{Clock, DomainError, Overview, Restored, Settings, Snapshot};
use taskies_middleware::{Caller, HttpError, JsonBody, PathParams};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::config::AppState;
use crate::helpers::system::SystemClock;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(overview, back_up))
        .routes(routes!(configure))
        .routes(routes!(delete_readable))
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

/// Permanently deletes the caller's pre-encryption backups after encryption finishes.
#[utoipa::path(
    delete,
    path = "/v1/backups/readable",
    tag = "backups",
    security(("bearerAuth" = [])),
    responses(
        (status = OK, description = "Remaining backups", body = DetailsResponse<BackupOverview>),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "Encryption is incomplete", body = ErrorResponse),
        (status = TOO_MANY_REQUESTS, description = "A backup or restore is running", body = ErrorResponse),
        (status = SERVICE_UNAVAILABLE, description = "Server backups are off", body = ErrorResponse),
    )
)]
pub async fn delete_readable(
    State(state): State<AppState>,
    caller: Caller,
) -> Result<Json<DetailsResponse<BackupOverview>>, HttpError> {
    state
        .backups
        .delete_readable(caller.user_id, SystemClock.now())
        .await?;
    overview(State(state), caller).await
}

/// Saves the schedule and retention count, and plans the next scheduled backup.
#[utoipa::path(
    put,
    path = "/v1/backups/settings",
    tag = "backups",
    security(("bearerAuth" = [])),
    request_body = BackupSettings,
    responses(
        (status = TOO_MANY_REQUESTS, description = "A backup or restore is running (`BACKUP_RATE_LIMITED`)", body = ErrorResponse),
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
    PathParams(id): PathParams<String>,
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
        (status = TOO_MANY_REQUESTS, description = "A backup or restore is running or a restore was recent (`BACKUP_RATE_LIMITED`)", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "Account changed while preparing the restore (`BACKUP_ACCOUNT_CHANGED`)", body = ErrorResponse),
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
    PathParams(id): PathParams<String>,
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
    // Dropping the HTTP future detaches the task. Finish the transaction and retention
    // even when the caller disconnects, and log the outcome from inside the task.
    tokio::spawn(async move {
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
    })
    .await
    .map_err(|error| DomainError::internal("api.backups.restore.failed", error))?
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
#[path = "../../tests/routes/backups.rs"]
mod tests;
