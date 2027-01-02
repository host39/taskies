use axum::Json;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use taskies_contracts::sharing::{ListInventory, ListInventoryRecord};
use taskies_contracts::{DetailsResponse, ErrorResponse};
use taskies_core::DomainError;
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
    let inventory = state
        .sharing
        .inventory(caller.user_id, group)
        .await
        .map_err(|error| match &error {
            DomainError::BusinessRule { rule_code, .. }
                if rule_code == "LIST_INVENTORY_TOO_LARGE" =>
            {
                HttpError::status(StatusCode::PAYLOAD_TOO_LARGE, &error.to_string(), rule_code)
            }
            _ => error.into(),
        })?;
    let records = inventory
        .records
        .into_iter()
        .map(|record| ListInventoryRecord {
            kind: record.kind.to_string(),
            id: record.id,
            version: record.seq.to_string(),
            updated_at: record.updated_at,
            data: record.data,
        })
        .collect();
    let data = ListInventory {
        group: group.to_string(),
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
