//! OpenAPI document (`/doc`): compiled with the `docs` feature and served only in `local`. See
//! `docs/openapi.md`.
//!
//! No Swagger UI page: it would load its assets from a CDN, and Taskies talks to no third party
//! (`docs/privacy.md`). Open `/doc` in any local OpenAPI viewer, or use the Bruno collection.

use taskies_contracts::ErrorResponse;
use utoipa::OpenApi;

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

#[cfg(feature = "docs")]
pub fn router(openapi: utoipa::openapi::OpenApi) -> axum::Router<crate::config::AppState> {
    use std::sync::Arc;

    use axum::{Json, routing::get};

    let openapi = Arc::new(openapi);
    axum::Router::new().route(
        "/doc",
        get(move || {
            let openapi = Arc::clone(&openapi);
            async move { Json(openapi) }
        }),
    )
}

#[cfg(all(test, feature = "docs"))]
#[path = "../../tests/routes/docs.rs"]
mod tests;
