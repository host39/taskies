//! Sync routes (`docs/sync.md`, "Taskies API"), mounted under `/api` behind rsauth's guard. Every
//! call works on the caller's own records only.

use axum::Json;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use taskies_contracts::{
    AcceptedChange, ClearRecordsRequest, DetailsResponse, ErrorResponse, PushChange, RecordVersion,
    RejectedChange, SyncRecord, SyncRequest, SyncResponse, SyncStatus,
};
use taskies_core::{Accepted, Change, MAX_PUSH, Record, Rejected, Status, Synced};
use taskies_middleware::{Caller, HttpError, JsonBody};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::config::AppState;

/// Largest sync request body. 500 changes of the largest size (256 KiB) would not fit: a device
/// with large records pushes them in smaller batches.
pub const BODY_LIMIT: usize = 16 * 1024 * 1024;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(sync))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .routes(routes!(status))
        .routes(routes!(clear))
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
    if body.push.len() > MAX_PUSH {
        let mut error = ErrorResponse::new(
            format!("A sync can push at most {MAX_PUSH} changes."),
            "TOO_MANY_CHANGES",
        );
        error.details = Some([("limit".to_owned(), MAX_PUSH.into())].into());
        return Err(HttpError::Status {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            body: Box::new(error),
        });
    }
    let push = body.push.into_iter().map(to_change).collect();
    let synced = state
        .sync
        .sync(caller.user_id, body.cursor.unwrap_or(0), push)
        .await?;
    Ok(Json(to_response(synced)))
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

pub(crate) fn to_change(change: PushChange) -> Change {
    Change {
        kind: change.kind,
        id: change.id,
        data: change.data,
        updated_at: change.updated_at,
        base: change.base,
    }
}

pub(crate) fn to_response(synced: Synced) -> SyncResponse {
    SyncResponse {
        cursor: synced.cursor,
        accepted: synced.accepted.into_iter().map(to_accepted).collect(),
        rejected: synced.rejected.into_iter().map(to_rejected).collect(),
        pull: synced.pull.into_iter().map(to_record).collect(),
        more: synced.more,
    }
}

fn to_accepted(accepted: Accepted) -> AcceptedChange {
    AcceptedChange {
        kind: accepted.kind.to_string(),
        id: accepted.id,
        seq: accepted.seq,
    }
}

fn to_rejected(rejected: Rejected) -> RejectedChange {
    RejectedChange {
        kind: rejected.kind,
        id: rejected.id,
        reason: rejected.reason.as_str().to_owned(),
        message: rejected.message,
        current: rejected.current.map(|record| RecordVersion {
            data: record.data,
            seq: record.seq,
            updated_at: record.updated_at,
        }),
    }
}

fn to_record(record: Record) -> SyncRecord {
    SyncRecord {
        kind: record.kind.to_string(),
        id: record.id,
        data: record.data,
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
mod tests {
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
                "accepted": [{ "kind": "labels", "id": "l1", "seq": 1 }],
                "rejected": [],
                "pull": [],
                "more": false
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
            { "kind": "labels", "id": "l2", "data": envelope("labels", "l2", &data, None),
              "updatedAt": 1, "base": null },
        ] });
        let response = call(&app, "POST", "/api/v1/sync", Some(&token), Some(push)).await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.body["accepted"][0]["id"], "l2");
        assert_eq!(response.body["rejected"][0]["id"], "l1");
        assert_eq!(
            response.body["rejected"][0]["message"],
            taskies_core::ENCRYPTION_ON
        );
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
                envelope(kind, id, data, None)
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
                    assert_eq!(data["e2ee"] == 1, encrypted, "{record}");
                }
            }
            let status = call(&app, "GET", "/api/v1/sync/status", Some(token), None).await;
            seen.push(status.body["data"]["counts"].clone());
        }
        assert_eq!(seen[0], seen[1]);
        assert_eq!(seen[0]["tasks"], Value::Null, "the only task was deleted");
        assert_eq!(seen[0]["projects"], 1);
    }
}
