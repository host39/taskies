use std::fs;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use axum::middleware::from_fn;
use http_body_util::BodyExt;
use taskies_middleware::security_headers;
use tower::ServiceExt;
use uuid::Uuid;

use crate::helpers::testing::app;
use crate::helpers::web::Web;

#[tokio::test]
async fn serves_the_pwa_without_shadowing_server_routes() {
    let root = std::env::temp_dir().join(format!("web-{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("static/wasm")).unwrap();
    fs::create_dir(root.join("icons")).unwrap();
    for name in [
        "favicon.svg",
        "manifest.webmanifest",
        "service-worker.js",
        "static/wasm/domain.123.wasm",
    ] {
        fs::write(root.join(name), name).unwrap();
    }
    fs::write(root.join("index.html"), "no policy").unwrap();
    assert!(Web::load(root.to_str().unwrap()).is_err());
    let page = r#"<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'"><title>Taskies</title>"#;
    fs::write(root.join("index.html"), page).unwrap();
    let web = Web::load(root.to_str().unwrap()).unwrap();
    fs::remove_dir_all(root).unwrap();
    let router = web.mount(app().await).layer(from_fn(security_headers));
    let get = |path: &str| {
        router
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
    };
    for path in [
        "/",
        "/today",
        "/index.html",
        "/auth/callback?code=example",
        "/projects/a%20b.c",
    ] {
        let response = get(path).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(
            response.headers()[header::CONTENT_SECURITY_POLICY],
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'"
        );
        assert_eq!(
            response.into_body().collect().await.unwrap().to_bytes(),
            page
        );
    }
    let wasm = get("/static/wasm/domain.123.wasm?v=1").await.unwrap();
    assert_eq!(wasm.headers()[header::CONTENT_TYPE], "application/wasm");
    assert!(
        wasm.headers()[header::CACHE_CONTROL]
            .to_str()
            .unwrap()
            .contains("immutable")
    );
    for path in ["/service-worker.js", "/manifest.webmanifest"] {
        assert_eq!(
            get(path).await.unwrap().headers()[header::CACHE_CONTROL],
            "no-cache"
        );
    }
    for path in [
        "/api/missing",
        "/health/missing",
        "/.well-known/unknown",
        "/static/missing.js",
        "/missing.css",
        "/mcp",
    ] {
        let response = get(path).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    }
    let response = get("/health").await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
}
