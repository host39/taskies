//! Health routes: API info, liveness, and readiness (database connectivity). `/api/health` is the
//! readiness check under the API prefix that `docs/sync.md` names, for clients that only know the
//! account's base URL.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use taskies_contracts::{HealthResponse, ReadyResponse, RootResponse};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::config::AppState;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(root))
        .routes(routes!(health))
        .routes(routes!(ready))
        .routes(routes!(api_health))
}

#[utoipa::path(
    get,
    path = "/",
    tag = "health",
    responses((status = OK, description = "API info", body = RootResponse))
)]
pub async fn root(State(state): State<AppState>) -> Json<RootResponse> {
    Json(RootResponse {
        status: "ok".to_owned(),
        environment: state.config.environment.to_string(),
    })
}

#[utoipa::path(
    get,
    path = "/health",
    tag = "health",
    responses((status = OK, description = "Liveness check", body = HealthResponse))
)]
pub async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "healthy".to_owned(),
    })
}

#[utoipa::path(
    get,
    path = "/health/ready",
    tag = "health",
    responses(
        (status = OK, description = "Readiness check: database connectivity", body = ReadyResponse),
        (status = SERVICE_UNAVAILABLE, description = "Service unavailable", body = ReadyResponse)
    )
)]
pub async fn ready(State(state): State<AppState>) -> (StatusCode, Json<ReadyResponse>) {
    check(&state).await
}

#[utoipa::path(
    get,
    path = "/api/health",
    tag = "health",
    responses(
        (status = OK, description = "Liveness and database check", body = ReadyResponse),
        (status = SERVICE_UNAVAILABLE, description = "Service unavailable", body = ReadyResponse)
    )
)]
pub async fn api_health(State(state): State<AppState>) -> (StatusCode, Json<ReadyResponse>) {
    check(&state).await
}

async fn check(state: &AppState) -> (StatusCode, Json<ReadyResponse>) {
    if taskies_database::ping(&state.db).await {
        let body = ReadyResponse {
            status: "healthy".to_owned(),
            database: "up".to_owned(),
        };
        (StatusCode::OK, Json(body))
    } else {
        let body = ReadyResponse {
            status: "unhealthy".to_owned(),
            database: "down".to_owned(),
        };
        (StatusCode::SERVICE_UNAVAILABLE, Json(body))
    }
}

#[cfg(test)]
#[path = "../../tests/routes/health.rs"]
mod tests;
