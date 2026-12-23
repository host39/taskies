//! Route modules. Each exposes `router()` with its OpenAPI-documented handlers; mount it here.

#[cfg(test)]
#[path = "../../tests/routes/accounts.rs"]
mod accounts;
pub mod assetlinks;
pub mod assistant;
pub mod attachments;
pub mod backups;
#[cfg(test)]
#[path = "../../tests/routes/copilot.rs"]
mod copilot;
#[cfg(feature = "docs")]
pub mod docs;
#[cfg(test)]
#[path = "../../tests/routes/forward.rs"]
mod forward;
pub mod health;
#[cfg(test)]
#[path = "../../tests/routes/mcp.rs"]
mod mcp;
pub mod occurrences;
mod oidc;
#[cfg(test)]
#[path = "../../tests/routes/passkey.rs"]
mod passkey;
#[cfg(test)]
#[path = "../../tests/routes/rekey.rs"]
mod rekey;
pub mod sharing;
#[cfg(test)]
#[path = "../../tests/routes/signin.rs"]
mod signin;
pub mod sync;
#[cfg(test)]
#[path = "../../tests/routes/vault.rs"]
mod vault;

use rsauth::RsAuth;
use taskies_contracts::ErrorResponse;
use taskies_middleware::method_not_allowed;
use utoipa::OpenApi;
use utoipa_axum::router::OpenApiRouter;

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
        (name = "sharing", description = "Who is in a shared list (docs/sync.md)"),
        (name = "attachments", description = "Attachment files of synced attachment records (docs/sync.md)")
    ),
    components(schemas(ErrorResponse))
)]
pub struct ApiDoc;

/// Every documented route, collected into one router plus the OpenAPI document:
///
/// - `/`, `/health`, `/health/ready`, `/api/health`: public
/// - `/api/auth/*` and `/api/admin/*`: rsauth's routes (password sign-in over OPAQUE, OpenID Connect, email)
/// - `/api/oidc/app`: public, the phone apps' OpenID Connect return page
/// - `/.well-known/assetlinks.json`: public, the Android app's Digital Asset Links
/// - `/api/v1/*`: behind rsauth's guard (`401` without a valid bearer token)
pub fn router(auth: &RsAuth) -> OpenApiRouter<AppState> {
    let v1 = sync::router()
        .merge(sharing::router())
        .merge(occurrences::router())
        .merge(attachments::router())
        .merge(backups::router())
        .merge(assistant::router());
    // The fallback goes in before the guard, so a wrong method needs a sign-in too.
    let (v1, v1_docs) = v1.split_for_parts();
    let v1 = v1
        .method_not_allowed_fallback(method_not_allowed)
        .layer(auth.guard());
    let mut api = auth.router().merge(OpenApiRouter::from(v1));
    api.get_openapi_mut().merge(v1_docs);
    // utoipa fills `info.license` from the workspace `license` in Cargo.toml.
    OpenApiRouter::with_openapi(ApiDoc::openapi())
        .merge(health::router())
        .merge(oidc::router())
        .merge(assetlinks::router())
        .nest("/api", api)
}
