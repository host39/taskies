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
#[path = "../../tests/routes/docs.rs"]
mod tests;
