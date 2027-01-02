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
mod fairness;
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

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::Method;
use axum::http::header::AUTHORIZATION;
use axum::middleware::{Next, from_fn_with_state};
use axum::response::Response;
use rsauth::{Guard, RsAuth, Scope, bearer};
use taskies_contracts::ErrorResponse;
use taskies_middleware::{method_not_allowed, not_found};
use tower::{ServiceBuilder, ServiceExt};
use utoipa::OpenApi;
use utoipa_axum::router::OpenApiRouter;

use crate::config::AppState;

#[derive(Debug, OpenApi)]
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
    let limits = fairness::Limits::default();
    let usual = sync::router()
        .merge(sharing::router())
        .merge(occurrences::router())
        .merge(backups::router());
    // The guard reads the body, so another limit goes outside it.
    let large =
        behind(&limits, auth.guard(), sync::large()).layer(DefaultBodyLimit::max(sync::BODY_LIMIT));
    let assistant = behind(&limits, auth.guard(), assistant::router())
        .layer(DefaultBodyLimit::max(assistant::BODY_LIMIT));
    let sharing_keys = behind(&limits, auth.guard(), sharing::key_routes())
        .layer(DefaultBodyLimit::max(sharing::KEY_BODY_LIMIT));
    let status = sync_status(&limits, auth);
    let (auth_routes, mut auth_docs) = auth.router().split_for_parts();
    auth_docs.paths.paths.remove("/auth/sharing/changes");
    auth_docs.paths.paths.remove("/auth/sharing/invitations");
    let api = OpenApiRouter::with_openapi(auth_docs)
        .merge(OpenApiRouter::from(
            auth_routes.layer(axum::middleware::from_fn(require_list_transaction)),
        ))
        .merge(behind(&limits, auth.guard(), usual))
        .merge(status)
        .merge(large)
        .merge(assistant)
        .merge(sharing_keys)
        .merge(behind(
            &limits,
            auth.guard().stream(),
            attachments::router(),
        ));
    // utoipa fills `info.license` from the workspace `license` in Cargo.toml.
    OpenApiRouter::with_openapi(ApiDoc::openapi())
        .merge(health::router())
        .merge(oidc::router())
        .merge(assetlinks::router())
        .nest("/api", api)
}

fn sync_status(limits: &fairness::Limits, auth: &RsAuth) -> OpenApiRouter<AppState> {
    let status = sync::status_route();
    let guard = auth.guard();
    if auth.read_credentials().is_none() {
        return behind(limits, guard, status);
    }

    let (routes, docs) = status.split_for_parts();
    let routes = routes
        .method_not_allowed_fallback(method_not_allowed)
        .layer(from_fn_with_state((limits.clone(), guard), status_guard));
    OpenApiRouter::with_openapi(docs).merge(OpenApiRouter::from(routes))
}

async fn status_guard(
    State((limits, session)): State<(fairness::Limits, Guard)>,
    request: Request,
    next: Next,
) -> Response {
    // RSAuth validates the bearer. This prefix only selects the credential guard.
    let read = request.method() == Method::GET
        && request
            .headers()
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(bearer)
            .is_some_and(|token| token.starts_with("rsauth_read_"));
    let guard = if read {
        session.scope(Scope::Read)
    } else {
        session
    };
    match ServiceBuilder::new()
        .layer(guard.clone().stream())
        .layer(from_fn_with_state(limits, fairness::admit))
        .layer(guard)
        .service(next)
        .oneshot(request)
        .await
    {
        Ok(response) => response,
        Err(never) => match never {},
    }
}

async fn require_list_transaction(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let path = path.strip_prefix("/api").unwrap_or(path);
    match (request.method(), path) {
        (&Method::POST, "/auth/sharing/changes")
        | (&Method::DELETE, "/auth/sharing/invitations") => not_found().await,
        _ => next.run(request).await,
    }
}

/// `routes` behind `guard`. The fallback goes in before the guard, so a wrong method needs a
/// sign-in too.
fn behind(
    limits: &fairness::Limits,
    guard: Guard,
    routes: OpenApiRouter<AppState>,
) -> OpenApiRouter<AppState> {
    let (routes, docs) = routes.split_for_parts();
    let routes = routes
        .method_not_allowed_fallback(method_not_allowed)
        // The outer guard authenticates the headers. The inner guard reuses the
        // caller and rechecks the session after receiving a non-streaming body.
        .layer(guard.clone())
        .layer(from_fn_with_state(limits.clone(), fairness::admit))
        .layer(guard.stream());
    OpenApiRouter::with_openapi(docs).merge(OpenApiRouter::from(routes))
}
