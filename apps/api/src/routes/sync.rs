//! Sync routes (`docs/sync.md`, "Taskies API"), mounted under `/api` behind rsauth's guard. Every
//! call works on the caller's own records only.

use std::collections::HashMap;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use taskies_contracts::sync::StoredJson;
use taskies_contracts::{
    AcceptedChange, ClearRecordsRequest, DetailsResponse, ErrorResponse, PairedLabelRequest,
    PairedPlanningFields, PairedTimeEntry, PairedTimeRequest, PairedTimeSnapshot,
    PlaintextSyncRequest, PushChange, RecordVersion, RejectedChange, SharedList, SyncRecord,
    SyncRequest, SyncResponse, SyncStatus,
};
use taskies_core::{
    Accepted, Change, DomainError, MAX_PUSH, RawData, Record, Rejected, Role, Status, Synced,
    domains::sync::services::{
        PairedCompletionEdit, PairedDeletionTarget, PairedLabelEdit, PairedLinkEdit,
        PairedNotesEdit, PairedPlanningEdit, PairedTaskCreate, PairedTimeTarget, PairedTitleEdit,
        PlanningFields,
    },
};
use taskies_middleware::{Caller, HttpError, JsonBody};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::config::AppState;

/// Largest sync request body. 500 changes of the largest size (256 KiB) would not fit: a device
/// with large records pushes them in smaller batches.
pub const BODY_LIMIT: usize = 16 * 1024 * 1024;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(status))
        .routes(routes!(clear))
}

/// The routes with bodies of up to [`BODY_LIMIT`].
pub fn large() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(sync))
        .routes(routes!(plaintext))
        .routes(routes!(retire_project))
        .routes(routes!(paired_time))
        .routes(routes!(paired_label))
}

/// Pushes the device's changes and pulls everyone else's, in one transaction.
#[utoipa::path(
    post,
    path = "/v1/sync",
    tag = "sync",
    security(("bearerAuth" = [])),
    request_body = SyncRequest,
    responses(
        (status = OK, description = "Accepted, rejected, and pulled records", body = SyncResponse),
        (status = BAD_REQUEST, description = "Malformed body (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = PAYLOAD_TOO_LARGE, description = "More than 500 changes (`TOO_MANY_CHANGES`) or a body over 16 MiB (`PAYLOAD_TOO_LARGE`)", body = ErrorResponse),
    )
)]
pub async fn sync(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(body): JsonBody<SyncRequest>,
) -> Result<Json<SyncResponse>, HttpError> {
    limit(&body.push)?;
    if let Some(completion) = body.paired_completion {
        if !body.push.is_empty()
            || body.cursor.is_some()
            || body.paired_title.is_some()
            || body.paired_notes.is_some()
            || body.paired_create.is_some()
            || body.paired_link.is_some()
            || body.paired_planning.is_some()
            || body.paired_deletion_state.is_some()
            || body.paired_delete.is_some()
        {
            return Err(DomainError::validation("Send a paired completion edit by itself.").into());
        }
        let result = state
            .sync
            .update_paired_completion(
                caller.user_id,
                PairedCompletionEdit {
                    id: completion.id,
                    base: completion.base,
                    server: completion.server,
                    remote_id: completion.remote_id,
                    done: completion.done,
                },
            )
            .await?;
        return Ok(Json(to_response(result)?));
    }
    if let Some(notes) = body.paired_notes {
        if !body.push.is_empty()
            || body.cursor.is_some()
            || body.paired_title.is_some()
            || body.paired_create.is_some()
            || body.paired_link.is_some()
            || body.paired_planning.is_some()
            || body.paired_deletion_state.is_some()
            || body.paired_delete.is_some()
        {
            return Err(DomainError::validation("Send a paired notes edit by itself.").into());
        }
        let result = state
            .sync
            .update_paired_notes(
                caller.user_id,
                PairedNotesEdit {
                    id: notes.id,
                    base: notes.base,
                    server: notes.server,
                    remote_id: notes.remote_id,
                    notes: notes.notes,
                },
            )
            .await?;
        return Ok(Json(to_response(result)?));
    }
    let read_deletion = body.paired_deletion_state.is_some();
    let write_deletion = body.paired_delete.is_some();
    if (read_deletion || write_deletion)
        && ((read_deletion && write_deletion)
            || !body.push.is_empty()
            || body.cursor.is_some()
            || body.paired_title.is_some()
            || body.paired_create.is_some()
            || body.paired_link.is_some()
            || body.paired_planning.is_some())
    {
        return Err(DomainError::validation("Send one paired deletion request by itself.").into());
    }
    if let Some(target) = body.paired_deletion_state {
        let result = state
            .sync
            .paired_deletion_state(caller.user_id, deletion_target(target))
            .await?;
        return Ok(Json(to_response(result)?));
    }
    if let Some(delete) = body.paired_delete {
        let result = state
            .sync
            .delete_paired_task(caller.user_id, deletion_target(delete.target), delete.base)
            .await?;
        return Ok(Json(to_response(result)?));
    }
    if let Some(planning) = body.paired_planning {
        if !body.push.is_empty()
            || body.cursor.is_some()
            || body.paired_title.is_some()
            || body.paired_link.is_some()
            || body.paired_create.is_some()
        {
            return Err(DomainError::validation("Send a paired planning edit by itself.").into());
        }
        let fields = match planning.planning {
            PairedPlanningFields::Schedule { start, due } => {
                PlanningFields::Schedule { start, due }
            }
            PairedPlanningFields::Priority { priority } => PlanningFields::Priority(priority),
        };
        let edit = PairedPlanningEdit {
            id: planning.id,
            base: planning.base,
            server: planning.server,
            remote_id: planning.remote_id,
            fields,
        };
        let result = state
            .sync
            .update_paired_planning(caller.user_id, edit)
            .await?;
        return Ok(Json(to_response(result)?));
    }
    if let Some(create) = body.paired_create {
        if !body.push.is_empty()
            || body.cursor.is_some()
            || body.paired_title.is_some()
            || body.paired_link.is_some()
        {
            return Err(DomainError::validation("Send a paired task creation by itself.").into());
        }
        let change = PairedTaskCreate {
            project_id: create.project_id,
            title: create.title,
            server: create.server,
            peer_user_id: create.peer_user_id,
            remote_id: create.remote_id,
        };
        let result = state
            .sync
            .create_paired_task(caller.user_id, change)
            .await?;
        return Ok(Json(to_response(result)?));
    }
    if let Some(link) = body.paired_link {
        if !body.push.is_empty() || body.cursor.is_some() || body.paired_title.is_some() {
            return Err(DomainError::validation("Send a paired task link by itself.").into());
        }
        let edit = PairedLinkEdit {
            id: link.id,
            base: link.base,
            server: link.server,
            remote_id: link.remote_id,
            created_at: link.created_at,
        };
        let result = state.sync.add_paired_link(caller.user_id, edit).await?;
        return Ok(Json(to_response(result)?));
    }
    if let Some(title) = body.paired_title {
        if !body.push.is_empty() || body.cursor.is_some() {
            return Err(DomainError::validation("Send a paired title edit by itself.").into());
        }
        let change = PairedTitleEdit {
            id: title.id,
            base: title.base,
            title: title.title,
            server: title.server,
            remote_id: title.remote_id,
        };
        let result = state
            .sync
            .update_paired_title(caller.user_id, change)
            .await?;
        return Ok(Json(to_response(result)?));
    }
    let push = body.push.into_iter().map(to_change).collect();
    let synced = state
        .sync
        .exchange(caller.user_id, body.cursor.unwrap_or(0), push, false)
        .await?;
    Ok(Json(with_share_names(&state, synced).await))
}

/// The sync of a device that is turning end-to-end encryption off: it takes only plaintext, also
/// while the account still has its key vault. Every record goes back through here before the
/// vault is disabled, so nothing is left that needs the key (`docs/e2ee.md`, "Turning Off").
#[utoipa::path(
    post,
    path = "/v1/sync/plaintext",
    tag = "sync",
    security(("bearerAuth" = [])),
    request_body = PlaintextSyncRequest,
    responses(
        (status = OK, description = "Accepted, rejected, and pulled records", body = SyncResponse),
        (status = BAD_REQUEST, description = "Malformed body (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = PAYLOAD_TOO_LARGE, description = "More than 500 changes (`TOO_MANY_CHANGES`) or a body over 16 MiB (`PAYLOAD_TOO_LARGE`)", body = ErrorResponse),
    )
)]
async fn plaintext(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(body): JsonBody<PlaintextSyncRequest>,
) -> Result<Json<SyncResponse>, HttpError> {
    limit(&body.push)?;
    let push = body.push.into_iter().map(to_change).collect();
    let synced = state
        .sync
        .exchange(caller.user_id, body.cursor.unwrap_or(0), push, true)
        .await?;
    Ok(Json(with_share_names(&state, synced).await))
}

/// Retire the verified source of a project transfer. No accepted rows means nothing changed.
#[utoipa::path(
    post,
    path = "/v1/sync/retire",
    tag = "sync",
    security(("bearerAuth" = [])),
    request_body = PlaintextSyncRequest,
    responses(
        (status = OK, description = "All source deletions accepted, or none", body = SyncResponse),
        (status = BAD_REQUEST, description = "Malformed retirement", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in first", body = ErrorResponse),
        (status = PAYLOAD_TOO_LARGE, description = "Project too large", body = ErrorResponse),
    )
)]
async fn retire_project(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(body): JsonBody<PlaintextSyncRequest>,
) -> Result<Json<SyncResponse>, HttpError> {
    limit(&body.push)?;
    let push = body.push.into_iter().map(to_change).collect();
    let result = state
        .sync
        .retire_project(caller.user_id, body.cursor.unwrap_or(0), push)
        .await?;
    Ok(Json(to_response(result)?))
}

/// Refuses more changes than one sync may push.
fn limit(push: &[PushChange]) -> Result<(), HttpError> {
    if push.len() <= MAX_PUSH {
        return Ok(());
    }
    let mut error = ErrorResponse::new(
        format!("A sync can push at most {MAX_PUSH} changes."),
        "TOO_MANY_CHANGES",
    );
    error.details = Some([("limit".to_owned(), MAX_PUSH.into())].into());
    Err(HttpError::Status {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        body: Box::new(error),
    })
}

/// Pair an existing owned label without changing its name or assignments.
#[utoipa::path(
    post,
    path = "/v1/sync/paired-label",
    tag = "sync",
    security(("bearerAuth" = [])),
    request_body = PairedLabelRequest,
    responses(
        (status = OK, description = "Accepted label reference", body = SyncResponse),
        (status = BAD_REQUEST, description = "Invalid reference", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "Label or reciprocal task unavailable", body = ErrorResponse),
    )
)]
async fn paired_label(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(input): JsonBody<PairedLabelRequest>,
) -> Result<Json<SyncResponse>, HttpError> {
    let result = state
        .sync
        .update_paired_label(
            caller.user_id,
            PairedLabelEdit {
                id: input.id,
                base: input.base,
                task_id: input.task_id,
                task_base: input.task_base,
                server: input.server,
                remote_task: input.remote_task,
                remote_label: input.remote_label,
                linked: input.linked,
                verify_assignment: input.verify_assignment.unwrap_or(false),
            },
        )
        .await?;
    Ok(Json(to_response(result)?))
}

/// Read a complete bounded time-entry snapshot for one live reciprocal link.
#[utoipa::path(
    post,
    path = "/v1/sync/paired-time",
    tag = "sync",
    security(("bearerAuth" = [])),
    request_body = PairedTimeRequest,
    responses(
        (status = OK, description = "Selected task and entry snapshot", body = DetailsResponse<PairedTimeSnapshot>),
        (status = BAD_REQUEST, description = "Invalid selected task", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = NOT_FOUND, description = "Task unavailable", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "Task is incompatible or exceeds the snapshot limit", body = ErrorResponse),
    )
)]
async fn paired_time(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(input): JsonBody<PairedTimeRequest>,
) -> Result<Json<DetailsResponse<PairedTimeSnapshot>>, HttpError> {
    let task_id = input.id.clone();
    let snapshot = state
        .sync
        .paired_time(
            caller.user_id,
            PairedTimeTarget {
                id: input.id,
                server: input.server,
                remote_id: input.remote_id,
            },
        )
        .await?;
    let entries = snapshot
        .entries
        .into_iter()
        .map(|entry| PairedTimeEntry {
            id: entry.id,
            started_at: entry.started_at,
            ended_at: entry.ended_at,
            paused_at: entry.paused_at,
            paused_ms: entry.paused_ms,
            note: entry.note,
            created_at: entry.created_at,
            updated_at: entry.updated_at,
        })
        .collect();
    Ok(Json(DetailsResponse {
        data: PairedTimeSnapshot {
            source_owner: snapshot.owner.to_string(),
            task_id,
            task_created_at: snapshot.task_created_at,
            generation: snapshot.generation,
            entries,
        },
    }))
}

/// The highest `seq` of the caller's records and how many live records each kind holds.
#[utoipa::path(
    get,
    path = "/v1/sync/status",
    tag = "sync",
    security(("bearerAuth" = [])),
    responses(
        (status = OK, description = "Sync status", body = DetailsResponse<SyncStatus>),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
    )
)]
pub async fn status(
    State(state): State<AppState>,
    caller: Caller,
) -> Result<Json<DetailsResponse<SyncStatus>>, HttpError> {
    let status = state.sync.status(caller.user_id).await?;
    Ok(Json(DetailsResponse {
        data: to_status(status),
    }))
}

/// Deletes every record of the caller, tombstones included, for resetting an account.
#[utoipa::path(
    delete,
    path = "/v1/records",
    tag = "sync",
    security(("bearerAuth" = [])),
    request_body = ClearRecordsRequest,
    responses(
        (status = NO_CONTENT, description = "Every record deleted"),
        (status = BAD_REQUEST, description = "`confirm` is not `true` (`VALIDATION_ERROR`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
    )
)]
pub async fn clear(
    State(state): State<AppState>,
    caller: Caller,
    JsonBody(body): JsonBody<ClearRecordsRequest>,
) -> Result<StatusCode, HttpError> {
    let deleted = state.sync.clear(caller.user_id, body.confirm).await?;
    tracing::info!(user_id = %caller.user_id, deleted, "api.records.cleared");
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn deletion_target(
    target: taskies_contracts::PairedDeletionTarget,
) -> PairedDeletionTarget {
    PairedDeletionTarget {
        id: target.id,
        server: target.server,
        remote_id: target.remote_id,
    }
}

fn to_change(change: PushChange) -> Change {
    Change {
        source_list: change.source_list,
        kind: change.kind,
        id: change.id,
        data: change.data,
        updated_at: change.updated_at,
        base: change.base,
    }
}

/// Adds display names for joined lists. The sync has already committed, so a directory
/// lookup failure can only omit names from this response.
async fn with_share_names(state: &AppState, synced: Synced<RawData>) -> SyncResponse {
    let names = super::sharing::names(
        state,
        synced
            .shares
            .iter()
            .flatten()
            .filter(|share| share.role != Role::Owner)
            .map(|share| share.owner),
    )
    .await;
    match names {
        Ok(names) => share_response(synced, &names),
        Err(error) => {
            tracing::warn!(?error, "api.sync.share-names.failed");
            share_response(synced, &HashMap::new())
        }
    }
}

fn to_response(synced: Synced) -> Result<SyncResponse, DomainError> {
    Ok(share_response(
        synced.map_pull(Record::encoded)?,
        &HashMap::new(),
    ))
}

fn share_response(synced: Synced<RawData>, names: &HashMap<Uuid, String>) -> SyncResponse {
    SyncResponse {
        cursor: synced.cursor,
        accepted: synced.accepted.into_iter().map(to_accepted).collect(),
        rejected: synced.rejected.into_iter().map(to_rejected).collect(),
        pull: synced.pull.into_iter().map(to_record).collect(),
        more: synced.more,
        shares: synced.shares.map(|shares| {
            shares
                .into_iter()
                .map(|share| SharedList {
                    id: share.list,
                    owner: share.owner.to_string(),
                    owner_name: names
                        .get(&share.owner)
                        .cloned()
                        .filter(|_| share.role != Role::Owner),
                    group: share.group,
                    people: (share.role == Role::Owner)
                        .then(|| share.people.iter().map(ToString::to_string).collect()),
                    role: share.role.to_string(),
                })
                .collect()
        }),
    }
}

fn to_accepted(accepted: Accepted) -> AcceptedChange {
    AcceptedChange {
        kind: accepted.kind.to_string(),
        id: accepted.id,
        seq: accepted.seq,
        revived: accepted.revived,
    }
}

fn to_rejected(rejected: Rejected) -> RejectedChange {
    RejectedChange {
        kind: rejected.kind,
        id: rejected.id,
        reason: rejected.reason.as_str().to_owned(),
        message: rejected.message,
        code: rejected.code.map(str::to_owned),
        current: rejected.current.map(|record| RecordVersion {
            data: record.data,
            seq: record.seq,
            updated_at: record.updated_at,
        }),
    }
}

fn to_record(record: Record<RawData>) -> SyncRecord {
    SyncRecord {
        kind: record.kind.to_string(),
        id: record.id,
        data: record.data.map(StoredJson),
        seq: record.seq,
        updated_at: record.updated_at,
    }
}

fn to_status(status: Status) -> SyncStatus {
    SyncStatus {
        seq: status.seq,
        counts: status
            .counts
            .into_iter()
            .map(|(kind, count)| (kind.to_string(), count))
            .collect(),
    }
}

#[cfg(test)]
#[path = "../../tests/routes/sync.rs"]
mod tests;
