//! Route modules. Each exposes `router()` with its OpenAPI-documented handlers; mount it here.

#[cfg(test)]
#[path = "../../tests/routes/accounts.rs"]
mod accounts;
pub mod assetlinks;
pub mod assistant;
pub mod attachments;
pub mod backups;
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
#[cfg(test)]
#[path = "../../tests/routes/signin.rs"]
mod signin;
pub mod sync;
#[cfg(test)]
#[path = "../../tests/routes/vault.rs"]
mod vault;

use rsauth::RsAuth;
use utoipa::OpenApi;
use utoipa_axum::router::OpenApiRouter;

use crate::config::AppState;
use crate::routes::docs::ApiDoc;

/// Every documented route, collected into one router plus the OpenAPI document:
///
/// - `/`, `/health`, `/health/ready`, `/api/health`: public
/// - `/api/auth/*` and `/api/admin/*`: rsauth's routes (password sign-in over OPAQUE, OpenID Connect, email)
/// - `/api/oidc/app`: public, the phone apps' OpenID Connect return page
/// - `/.well-known/assetlinks.json`: public, the Android app's Digital Asset Links
/// - `/api/v1/*`: behind rsauth's guard (`401` without a valid bearer token)
pub fn router(auth: &RsAuth) -> OpenApiRouter<AppState> {
    let v1 = sync::router()
        .merge(occurrences::router())
        .merge(attachments::router())
        .merge(backups::router())
        .merge(assistant::router())
        .layer(auth.guard());
    // utoipa fills `info.license` from the workspace `license` in Cargo.toml.
    OpenApiRouter::with_openapi(ApiDoc::openapi())
        .merge(health::router())
        .merge(oidc::router())
        .merge(assetlinks::router())
        .nest("/api", auth.router().merge(v1))
}
