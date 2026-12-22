//! Account-owned recurrence receipts for tasks already paired to Milestones.

use axum::{Json, extract::State};
use serde::Deserialize;
use serde_json::{Value, json};
use taskies_contracts::ErrorResponse;
use taskies_core::{
    DomainError, MAX_ID,
    domains::sync::services::{OccurrenceAction, OccurrenceEdit},
};
use taskies_middleware::{Caller, HttpError, JsonBody, PathParams};
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use crate::config::AppState;

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    #[schema(value_type = String, format = "uuid")]
    id: Uuid,
    base: i64,
    local: Option<String>,
    #[schema(value_type = Option<String>, format = "uuid")]
    undo: Option<Uuid>,
}

pub(super) fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(read, write))
}

#[utoipa::path(
    get, path = "/v1/tasks/{id}/occurrence", tag = "sync",
    operation_id = "getTaskOccurrence",
    security(("bearerAuth" = [])),
    params(("id" = String, Path)),
    responses(
        (status = 200, description = "The current task sequence and accepted recurrence summary", body = Object),
        (status = 401, description = "Sign in required", body = ErrorResponse),
        (status = 404, description = "Task not found", body = ErrorResponse),
        (status = 422, description = "Task is ineligible for recurrence sync", body = ErrorResponse)
    )
)]
async fn read(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(id): PathParams<String>,
) -> Result<Json<Value>, HttpError> {
    validate_id(&id)?;
    let result = state.sync.occurrence(caller.user_id, &id).await?;
    Ok(Json(json!({"seq": result.seq, "summary": result.summary})))
}

#[utoipa::path(
    post, path = "/v1/tasks/{id}/occurrence", tag = "sync",
    operation_id = "updateTaskOccurrence",
    security(("bearerAuth" = [])),
    params(("id" = String, Path)),
    request_body = Edit,
    responses(
        (status = 200, description = "The accepted receipt or current version on a stale base", body = Object),
        (status = 400, description = "Invalid occurrence edit", body = ErrorResponse),
        (status = 401, description = "Sign in required", body = ErrorResponse),
        (status = 404, description = "Task not found", body = ErrorResponse),
        (status = 422, description = "Task is ineligible for recurrence sync", body = ErrorResponse)
    )
)]
async fn write(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(id): PathParams<String>,
    JsonBody(input): JsonBody<Edit>,
) -> Result<Json<Value>, HttpError> {
    validate_id(&id)?;
    if !(1..=(1_i64 << 53) - 1).contains(&input.base) {
        return Err(DomainError::validation("Use the task's current sync sequence.").into());
    }
    let action = match (input.local, input.undo) {
        (Some(local), None) if local.len() <= 32 => OccurrenceAction::Complete(local),
        (None, Some(receipt)) => OccurrenceAction::Undo(receipt),
        _ => return Err(DomainError::validation("Complete or undo one occurrence.").into()),
    };
    let edit = OccurrenceEdit {
        id: input.id,
        base: input.base,
        action,
    };
    let result = state
        .sync
        .change_occurrence(caller.user_id, &id, edit)
        .await?;
    Ok(Json(json!({"seq": result.seq, "summary": result.summary})))
}

fn validate_id(id: &str) -> Result<(), DomainError> {
    if id.is_empty() || id.chars().count() > MAX_ID || id.chars().any(char::is_control) {
        return Err(DomainError::validation("Enter a valid task ID."));
    }
    Ok(())
}

#[cfg(test)]
#[path = "../../tests/routes/occurrences.rs"]
mod tests;
