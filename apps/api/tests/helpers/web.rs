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

#[tokio::test]
async fn selects_web_asset_encodings_and_revalidates_the_selected_bytes() {
    const WASM: [u8; 8] = *b"\0asm\x01\0\0\0";
    const BROTLI: [u8; 12] = [139, 3, 128, 0, 97, 115, 109, 1, 0, 0, 0, 3];
    const GZIP: [u8; 28] = [
        31, 139, 8, 0, 0, 0, 0, 0, 0, 3, 99, 72, 44, 206, 101, 100, 96, 96, 0, 0, 206, 51, 75, 28,
        8, 0, 0, 0,
    ];
    let root = std::env::temp_dir().join(format!("web-compressed-{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("static")).unwrap();
    fs::create_dir(root.join("icons")).unwrap();
    for (name, bytes) in [
        (
            "index.html",
            br#"<meta http-equiv="Content-Security-Policy" content="default-src 'self';">"#
                .as_slice(),
        ),
        ("favicon.svg", b"<svg></svg>"),
        ("manifest.webmanifest", b"{}"),
        ("service-worker.js", b"// fixture"),
        ("static/domain.wasm", WASM.as_slice()),
        ("static/domain.wasm.br", BROTLI.as_slice()),
        ("static/domain.wasm.gz", GZIP.as_slice()),
    ] {
        fs::write(root.join(name), bytes).unwrap();
    }
    let web = Web::load(root.to_str().unwrap()).unwrap();
    fs::remove_dir_all(root).unwrap();
    let router = web.mount(
        axum::Router::new()
            .route("/api/test", axum::routing::get(|| async { "api" }))
            .fallback(|| async { StatusCode::NOT_FOUND }),
    );
    let request = |method, path, encoding, etag: Option<&str>| {
        let mut request = Request::builder().method(method).uri(path);
        if let Some(value) = encoding {
            request = request.header(header::ACCEPT_ENCODING, value);
        }
        if let Some(value) = etag {
            request = request.header(header::IF_NONE_MATCH, value);
        }
        router.clone().oneshot(request.body(Body::empty()).unwrap())
    };
    let path = "/static/domain.wasm";
    let mut tags = Vec::new();
    for (accept, encoding, bytes) in [
        (None, None, WASM.as_slice()),
        (Some("br, gzip"), Some("br"), BROTLI.as_slice()),
        (Some("br;q=0.1, gzip;q=0.9"), Some("gzip"), GZIP.as_slice()),
        (Some("br;q=0, *;q=0.5"), Some("gzip"), GZIP.as_slice()),
        (Some("identity;q=1, br;q=0.5"), None, WASM.as_slice()),
    ] {
        let response = request("GET", path, accept, None).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/wasm");
        assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
        let headers = response.headers();
        assert_eq!(
            headers
                .get(header::CONTENT_ENCODING)
                .and_then(|value| value.to_str().ok()),
            encoding
        );
        tags.push(headers[header::ETAG].to_str().unwrap().to_owned());
        assert_eq!(
            response.into_body().collect().await.unwrap().to_bytes(),
            bytes
        );
    }
    assert_ne!(tags[0], tags[1]);
    assert_ne!(tags[1], tags[2]);
    let weak = format!("W/{}", tags[1]);
    let same = request("GET", path, Some("br"), Some(&weak)).await.unwrap();
    assert_eq!(same.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(same.headers()[header::ETAG], tags[1]);
    assert!(
        same.into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );
    let different = request("GET", path, Some("gzip"), Some(&tags[1]))
        .await
        .unwrap();
    assert_eq!(different.status(), StatusCode::OK);
    let head = request("HEAD", path, Some("br"), None).await.unwrap();
    assert_eq!(head.headers()[header::CONTENT_LENGTH], "12");
    assert!(
        head.into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );

    let unchanged_head = request("HEAD", path, Some("br"), Some(&tags[1]))
        .await
        .unwrap();
    assert_eq!(unchanged_head.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(unchanged_head.headers()[header::CONTENT_LENGTH], "12");
    assert!(
        unchanged_head
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );

    let index = request("GET", "/", None, None).await.unwrap();
    assert_eq!(index.headers()[header::CACHE_CONTROL], "no-cache");
    let etag = index.headers()[header::ETAG].to_str().unwrap();
    assert_eq!(
        request("GET", "/today", None, Some(etag))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_MODIFIED
    );
    assert_eq!(
        request("GET", path, Some("identity;q=0, *;q=0"), None)
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_ACCEPTABLE
    );
    assert_eq!(
        request("GET", "/static/domain.wasm.br", None, None)
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let api = request("GET", "/api/test", Some("br, gzip"), None)
        .await
        .unwrap();
    assert_eq!(api.status(), StatusCode::OK);
    assert!(!api.headers().contains_key(header::CONTENT_ENCODING));
}
