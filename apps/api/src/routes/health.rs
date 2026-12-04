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
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use serde_json::json;
    use taskies_database::{DbConfig, Env};
    use taskies_middleware::REQUEST_ID_HEADER;

    use crate::helpers::testing::{app, app_with, config, get, send};

    #[tokio::test]
    async fn root_returns_api_info() {
        let response = get(app().await, "/").await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(
            response.body,
            json!({ "status": "ok", "environment": "local" })
        );
    }

    #[tokio::test]
    async fn health_returns_healthy_status() {
        let response = get(app().await, "/health").await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.body, json!({ "status": "healthy" }));
    }

    #[tokio::test]
    async fn ready_returns_503_when_the_database_is_unreachable() {
        let response = get(app().await, "/health/ready").await;
        assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.body,
            json!({ "status": "unhealthy", "database": "down" })
        );
    }

    #[tokio::test]
    #[ignore = "requires Postgres: run `make test-db`"]
    async fn ready_returns_healthy_when_the_database_is_reachable() {
        let db = DbConfig::parse(&Env::load()).expect("DB_* variables are set");
        let response = get(
            app_with(crate::AppConfig { db, ..config() }).await,
            "/health/ready",
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(
            response.body,
            json!({ "status": "healthy", "database": "up" })
        );
    }

    #[tokio::test]
    async fn echoes_the_incoming_request_id() {
        let request = Request::builder()
            .uri("/health")
            .header(REQUEST_ID_HEADER, "ray-health")
            .body(Body::empty())
            .expect("request");
        let response = send(app().await, request).await;
        assert_eq!(response.headers[REQUEST_ID_HEADER], "ray-health");
    }

    #[tokio::test]
    async fn unknown_routes_return_the_error_envelope() {
        let response = get(app().await, "/missing").await;
        assert_eq!(response.status, StatusCode::NOT_FOUND);
        assert_eq!(response.body["error"], "Not found");
        assert_eq!(response.body["code"], "NOT_FOUND");
        assert!(response.body["requestId"].is_string());
    }

    #[tokio::test]
    async fn api_health_reports_the_database() {
        let response = get(app().await, "/api/health").await;
        assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.body["database"], "down");
    }

    #[tokio::test]
    async fn allows_the_web_dev_origin_with_a_bearer_token() {
        let request = Request::builder()
            .method("OPTIONS")
            .uri("/api/v1/sync")
            .header("origin", "http://localhost:4000")
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "authorization, content-type",
            )
            .body(Body::empty())
            .expect("request");
        let response = send(app().await, request).await;
        assert_eq!(
            response.headers["access-control-allow-origin"],
            "http://localhost:4000"
        );
        let allowed = response.headers["access-control-allow-headers"]
            .to_str()
            .expect("ascii");
        assert!(allowed.contains("authorization"), "{allowed}");
    }
}
