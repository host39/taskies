//! Route modules. Each exposes `router()` with its OpenAPI-documented handlers; mount it here.

pub mod attachments;
pub mod docs;
pub mod health;
#[cfg(test)]
mod mcp;
pub mod oidc;
pub mod sync;

use rsauth::RsAuth;
use utoipa::OpenApi;
use utoipa_axum::router::OpenApiRouter;

use crate::config::AppState;
use crate::routes::docs::ApiDoc;

/// Every documented route, collected into one router plus the OpenAPI document:
///
/// - `/`, `/health`, `/health/ready`, `/api/health`: public
/// - `/api/auth/*` and `/api/admin/*`: rsauth's routes (password sign-in)
/// - `/api/oidc/app`: public, the phone apps' OpenID Connect return page
/// - `/api/v1/*`: behind rsauth's guard (`401` without a valid bearer token)
pub fn router(auth: &RsAuth) -> OpenApiRouter<AppState> {
    let v1 = sync::router()
        .merge(attachments::router())
        .layer(auth.guard());
    // utoipa fills `info.license` from the workspace `license` in Cargo.toml.
    OpenApiRouter::with_openapi(ApiDoc::openapi())
        .merge(health::router())
        .merge(oidc::router())
        .nest("/api", auth.router().merge(v1))
}
