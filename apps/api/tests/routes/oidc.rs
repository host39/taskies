use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use tower::ServiceExt;

use crate::helpers::testing::app;
use crate::routes::oidc::{page, target};

#[test]
fn passes_on_only_the_answer_once() {
    assert_eq!(
        target("code=abc&state=xyz&iss=https%3A%2F%2Fauth.example.com&code=evil&next=%2Felsewhere"),
        "app.taskies:/oidc?code=abc&state=xyz&iss=https%3A%2F%2Fauth.example.com"
    );
    assert_eq!(
        target("error=access_denied&error_description=No+thanks&state=s"),
        "app.taskies:/oidc?error=access_denied&error_description=No+thanks&state=s"
    );
    assert_eq!(target(""), "app.taskies:/oidc");
}

#[test]
fn never_writes_markup_from_the_query() {
    let link = target("code=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=%27");
    let html = page(&link);
    assert!(!html.contains("<script"));
    assert!(!html.contains("\"><"));
    assert!(html.contains(
        "app.taskies:/oidc?code=%22%3E%3Cscript%3Ealert%281%29%3C%2Fscript%3E&amp;state=%27"
    ));
}

#[tokio::test]
async fn serves_a_page_that_opens_the_app() {
    let request = Request::builder()
        .uri("/api/oidc/app?code=abc&state=xyz")
        .body(Body::empty())
        .expect("request");
    let response = app().await.oneshot(request).await.expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers().clone();
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
    assert!(
        headers[header::CONTENT_TYPE]
            .to_str()
            .unwrap_or_default()
            .starts_with("text/html")
    );
    let body = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    let html = String::from_utf8(body.to_vec()).expect("utf-8");
    assert!(html.contains(r#"href="app.taskies:/oidc?code=abc&amp;state=xyz""#));
}
