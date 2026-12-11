//! The return page of OpenID Connect sign-in in the Android and iOS apps (`docs/sync.md`, "OpenID
//! Connect in the apps"). Providers such as Authelia accept only `http` and `https` redirect URIs,
//! so the phone apps register `<server>/api/oidc/app` at the provider, and this page hands the
//! provider's answer to the app through its own link scheme (`app.taskies:/oidc`). RFC 8252
//! section 8.1: the code is useless without the PKCE verifier that only the app holds, so an app
//! that claims the scheme as well learns nothing it can redeem.
//!
//! Only the answer's own parameters are passed on, encoded again, and the page loads nothing,
//! runs no script, and sends no `Referer`.

use axum::extract::RawQuery;
use axum::http::header;
use axum::response::IntoResponse;
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::config::AppState;

/// Where the apps take the answer: the deep link they register (`apps/apk`, `apps/ios`).
pub const APP_RETURN: &str = "app.taskies:/oidc";

/// The parameters of an authorization response (RFC 6749 section 4.1.2, RFC 9207 `iss`).
const PARAMETERS: [&str; 6] = [
    "code",
    "state",
    "iss",
    "error",
    "error_description",
    "error_uri",
];

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(app_return))
}

#[utoipa::path(
    get,
    path = "/api/oidc/app",
    tag = "oidc",
    responses((
        status = OK,
        description = "A page that opens the Taskies app with the provider's answer",
        content_type = "text/html"
    ))
)]
pub async fn app_return(RawQuery(query): RawQuery) -> impl IntoResponse {
    let link = target(query.as_deref().unwrap_or_default());
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        page(&link),
    )
}

/// The app link with the answer's parameters in `query`, each once, encoded again.
pub fn target(query: &str) -> String {
    let mut kept = url::form_urlencoded::Serializer::new(String::new());
    let mut seen = Vec::new();
    for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if PARAMETERS.contains(&name.as_ref()) && !seen.contains(&name) {
            kept.append_pair(&name, &value);
            seen.push(name);
        }
    }
    let kept = kept.finish();
    if kept.is_empty() {
        APP_RETURN.to_owned()
    } else {
        format!("{APP_RETURN}?{kept}")
    }
}

/// The page: opens `link` at once, with a button for browsers that wait for a tap first.
fn page(link: &str) -> String {
    let link = escape(link);
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url={link}">
<title>Taskies | Signing In</title>
<style>
body {{ font-family: system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #fafafa; color: #202020; }}
main {{ max-width: 22rem; padding: 1.5rem; text-align: center; }}
a {{ display: inline-block; margin-top: 1rem; padding: 0.75rem 1.25rem; border-radius: 0.5rem; background: #dc4c3e; color: #fff; text-decoration: none; font-weight: 600; }}
@media (prefers-color-scheme: dark) {{ body {{ background: #1e1e1e; color: #f0f0f0; }} }}
</style>
</head>
<body>
<main>
<h1>Back to Taskies</h1>
<p>Taskies finishes signing in. If it does not open, tap the button.</p>
<a href="{link}">Open Taskies</a>
</main>
</body>
</html>
"#
    )
}

/// HTML-escapes an attribute value.
fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use crate::helpers::testing::app;
    use crate::routes::oidc::{page, target};

    #[test]
    fn passes_on_only_the_answer_once() {
        assert_eq!(
            target(
                "code=abc&state=xyz&iss=https%3A%2F%2Fauth.example.com&code=evil&next=%2Felsewhere"
            ),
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
}
