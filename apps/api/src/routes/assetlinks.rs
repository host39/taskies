//! The Digital Asset Links of the Android app (`docs/e2ee.md`, "Where Keys Work"). Android's
//! Credential Manager lets the app use security keys and passkeys of this host's relying party
//! only when `https://<host>/.well-known/assetlinks.json` lists the app's package and signing
//! certificates. The file says nothing about users: it is the same for everyone, and `404` until
//! the operator sets `ANDROID_CERT_FINGERPRINTS` (`docs/env.md`, "Android App").

use axum::Json;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::config::AppState;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(assetlinks))
}

#[utoipa::path(
    get,
    path = "/.well-known/assetlinks.json",
    tag = "android",
    responses(
        (
            status = OK,
            description = "The Android app's package and signing certificates, for Credential Manager",
            content_type = "application/json"
        ),
        (status = NOT_FOUND, description = "No Android app configured")
    )
)]
pub async fn assetlinks(State(state): State<AppState>) -> Response {
    let android = &state.config.android;
    if android.fingerprints.is_empty() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let statements = json!([{
        "relation": ["delegate_permission/common.get_login_creds"],
        "target": {
            "namespace": "android_app",
            "package_name": android.package,
            "sha256_cert_fingerprints": android.fingerprints,
        },
    }]);
    (
        [(header::CACHE_CONTROL, "public, max-age=3600")],
        Json(statements),
    )
        .into_response()
}

#[cfg(test)]
#[path = "../../tests/routes/assetlinks.rs"]
mod tests;
