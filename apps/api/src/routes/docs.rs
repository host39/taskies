//! OpenAPI document (`/doc`). See `docs/openapi.md`.
//!
//! No Swagger UI page: it would load its assets from a CDN, and Taskies talks to no third party
//! (`docs/privacy.md`). Open `/doc` in any local OpenAPI viewer, or use the Bruno collection.

use std::sync::Arc;

use axum::routing::get;
use axum::{Json, Router};
use taskies_contracts::ErrorResponse;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as OpenApiDocument;

use crate::config::AppState;

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Taskies API",
        version = "0.0.0",
        description = "The Taskies API: password sign-in over OPAQUE (rsauth, under /api/auth) and record sync (/api/v1)."
    ),
    tags(
        (name = "health", description = "Liveness and readiness checks"),
        (name = "android", description = "Digital Asset Links of the Android app (docs/e2ee.md)"),
        (name = "oidc", description = "The phone apps' OpenID Connect return page (docs/sync.md)"),
        (name = "sync", description = "Record sync for the Taskies API (docs/sync.md)"),
        (name = "attachments", description = "Attachment files of synced attachment records (docs/sync.md)")
    ),
    components(schemas(ErrorResponse))
)]
pub struct ApiDoc;

pub fn router(openapi: OpenApiDocument) -> Router<AppState> {
    let openapi = Arc::new(openapi);
    Router::new().route(
        "/doc",
        get(move || {
            let openapi = Arc::clone(&openapi);
            async move { Json(openapi) }
        }),
    )
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, X_CONTENT_TYPE_OPTIONS};

    use crate::helpers::testing::{app, get};

    #[tokio::test]
    async fn serves_the_openapi_document() {
        let response = get(app().await, "/doc").await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.body["info"]["title"], "Taskies API");
        assert_eq!(
            response.body["info"]["license"]["name"],
            "PolyForm-Noncommercial-1.0.0"
        );
        assert!(response.body["paths"]["/health/ready"].is_object());
        assert!(response.body["components"]["schemas"]["ErrorResponse"].is_object());
        for path in [
            "/api/health",
            "/api/auth/opaque/login/start",
            "/api/v1/sync",
            "/api/v1/sync/status",
            "/api/v1/attachments/{id}",
            "/api/v1/records",
        ] {
            assert!(response.body["paths"][path].is_object(), "{path} missing");
        }
        assert!(response.body["components"]["securitySchemes"]["bearerAuth"].is_object());
    }

    #[tokio::test]
    async fn json_routes_get_the_security_headers() {
        let response = get(app().await, "/doc").await;
        assert_eq!(
            response.headers[CONTENT_SECURITY_POLICY],
            "default-src 'none'; frame-ancestors 'none'"
        );
        assert_eq!(response.headers[X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(response.headers[CACHE_CONTROL], "no-store");
    }

    #[tokio::test]
    async fn serves_no_swagger_ui() {
        assert_eq!(get(app().await, "/ui").await.status, StatusCode::NOT_FOUND);
    }
}
