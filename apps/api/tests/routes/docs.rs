use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, X_CONTENT_TYPE_OPTIONS};

use taskies_core::Environment;

use crate::AppConfig;
use crate::helpers::testing::{app, app_with, call, config, get};
use crate::routes::docs::SWAGGER_UI_POLICY;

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
    for method in ["get", "post"] {
        let operation = &response.body["paths"]["/api/v1/assistant"][method];
        assert!(operation["security"][0]["bearerAuth"].is_array());
        assert!(operation["responses"]["401"].is_object());
    }
    assert!(response.body["components"]["securitySchemes"]["bearerAuth"].is_object());
}

#[tokio::test]
async fn every_documented_account_operation_requires_sign_in() {
    let app = app().await;
    let document = get(app.clone(), "/doc").await;
    assert_eq!(document.status, StatusCode::OK);
    let paths = document.body["paths"]
        .as_object()
        .expect("OpenAPI path items");
    let methods = ["get", "post", "put", "patch", "delete", "head", "options"];
    let mut checked = 0;
    for (path, operations) in paths
        .iter()
        .filter(|(path, _)| path.starts_with("/api/v1/"))
    {
        let path = path
            .split('/')
            .map(|part| {
                if part.starts_with('{') && part.ends_with('}') {
                    "0f65ca70-826e-4e15-abc7-c537353c960b"
                } else {
                    part
                }
            })
            .collect::<Vec<_>>()
            .join("/");
        for method in methods
            .iter()
            .filter(|method| operations[**method].is_object())
        {
            let method = method.to_ascii_uppercase();
            let response = call(&app, &method, &path, None, None).await;
            assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{method} {path}");
            checked += 1;
        }
    }
    assert!(checked >= 30, "covered only {checked} account operations");
}

#[tokio::test]
async fn json_routes_get_the_security_headers() {
    let response = get(app().await, "/health").await;
    assert_eq!(
        response.headers[CONTENT_SECURITY_POLICY],
        "default-src 'none'; frame-ancestors 'none'"
    );
    assert_eq!(response.headers[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(response.headers[CACHE_CONTROL], "no-store");
}

#[tokio::test]
async fn serves_swagger_ui_from_the_binary() {
    for path in ["/ui/", "/ui/swagger-ui-bundle.js", "/ui/swagger-ui.css"] {
        let response = get(app().await, path).await;
        assert_eq!(response.status, StatusCode::OK, "{path}");
        assert_eq!(response.headers[CONTENT_SECURITY_POLICY], SWAGGER_UI_POLICY);
    }
}

#[tokio::test]
async fn stays_closed_outside_local() {
    for environment in [
        Environment::Development,
        Environment::Staging,
        Environment::Production,
    ] {
        let settings = AppConfig {
            environment,
            ..config()
        };
        let app = app_with(settings).await;
        for path in ["/doc", "/ui", "/ui/"] {
            let response = get(app.clone(), path).await;
            assert_eq!(response.status, StatusCode::NOT_FOUND, "{path}");
        }
    }
}
