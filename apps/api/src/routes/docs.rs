//! OpenAPI document (`/doc`) and Swagger UI (`/ui`): compiled with the `docs` feature and mounted
//! only in `local`. See `docs/openapi.md`.

use axum::Router;
use axum::http::HeaderValue;
use axum::http::header::CONTENT_SECURITY_POLICY;
use axum::middleware::map_response;
use axum::response::Response;
use utoipa::openapi::OpenApi as OpenApiDocument;
use utoipa_swagger_ui::{Config, SwaggerUi};

use crate::config::AppState;

/// Swagger UI runs its own scripts and styles and calls the API; nothing comes from another host.
/// It sets one inline style, which a browser blocks without `'unsafe-inline'`.
const SWAGGER_UI_POLICY: &str = "default-src 'none'; script-src 'self'; \
    style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; \
    base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Swagger UI is compiled into the binary, so the page makes no third-party request.
/// `validator_url("none")` keeps it from sending the spec address to validator.swagger.io.
pub fn router(openapi: OpenApiDocument) -> Router<AppState> {
    let swagger = SwaggerUi::new("/ui")
        .url("/doc", openapi)
        .config(Config::from("/doc").validator_url("none"));
    Router::from(swagger).layer(map_response(swagger_policy))
}

async fn swagger_policy(mut response: Response) -> Response {
    response.headers_mut().insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(SWAGGER_UI_POLICY),
    );
    response
}

#[cfg(test)]
#[path = "../../tests/routes/docs.rs"]
mod tests;
