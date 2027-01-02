use axum::Json;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use taskies_contracts::sharing::{ListInventory, ListInventoryRecord};
use taskies_contracts::{DetailsResponse, ErrorResponse};
use taskies_core::domains::sharing::sealed_member_view;
use taskies_core::{DomainError, DomainResult, Record};
use taskies_database::SqlxShareRepository;
use taskies_middleware::{Caller, HttpError, PathParams};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;
use uuid::Uuid;

use crate::config::AppState;

pub(super) fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(read))
}

#[utoipa::path(
    get,
    path = "/v1/list-inventories/{groupId}",
    tag = "sharing",
    operation_id = "listInventory",
    security(("bearerAuth" = [])),
    params(("groupId" = Uuid, Path, description = "The list's RSAuth group")),
    responses(
        (status = OK, description = "Complete shared record inventory at one boundary", body = DetailsResponse<ListInventory>),
        (status = UNAUTHORIZED, description = "Sign in required", body = ErrorResponse),
        (status = NOT_FOUND, description = "No accessible encrypted list for this group", body = ErrorResponse),
        (status = PAYLOAD_TOO_LARGE, description = "The whole list exceeds the inventory bounds", body = ErrorResponse),
        (status = UNPROCESSABLE_ENTITY, description = "The full stored inventory cannot be used", body = ErrorResponse),
    )
)]
async fn read(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(group): PathParams<Uuid>,
) -> Result<Response, HttpError> {
    let inventory = SqlxShareRepository::new(state.db)
        .inventory(caller.user_id, group)
        .await
        .map_err(|error| match &error {
            DomainError::BusinessRule { rule_code, .. }
                if rule_code == "LIST_INVENTORY_TOO_LARGE" =>
            {
                HttpError::status(StatusCode::PAYLOAD_TOO_LARGE, &error.to_string(), rule_code)
            }
            _ => error.into(),
        })?
        .ok_or_else(|| DomainError::not_found("List group", group.to_string()))?;
    let group = group.to_string();
    let records = inventory
        .records
        .into_iter()
        .map(|record| shared_record(record, &group, &inventory.list))
        .collect::<DomainResult<_>>()?;
    let data = ListInventory {
        group,
        list: inventory.list,
        feed: format!("taskies-list-v1:{}", inventory.history),
        boundary: inventory.boundary.to_string(),
        records,
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(DetailsResponse { data }),
    )
        .into_response())
}

fn shared_record(record: Record, group: &str, list: &str) -> DomainResult<ListInventoryRecord> {
    let invalid = || {
        DomainError::business_rule(
            "This list contains a record that cannot be verified.",
            "LIST_INVENTORY_INVALID",
        )
    };
    let data = record
        .data
        .as_ref()
        .and_then(|data| sealed_member_view(record.kind, data, group, list))
        .ok_or_else(invalid)?;
    Ok(ListInventoryRecord {
        kind: record.kind.to_string(),
        id: record.id,
        version: record.seq.to_string(),
        updated_at: record.updated_at,
        data,
    })
}
