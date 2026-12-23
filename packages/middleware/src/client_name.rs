//! `X-Client-Name`: how an app that runs in a browser page names its sign-in. A page cannot set
//! `User-Agent`, which the account's session list shows, so without this the session of the Copilot
//! plugin (`apps/copilot`) would look like the browser's own.

use axum::extract::Request;
use axum::http::HeaderValue;
use axum::http::header::USER_AGENT;
use axum::middleware::Next;
use axum::response::Response;

const HEADER: &str = "x-client-name";
const MAX_LENGTH: usize = 64;

/// Puts a client's name in front of the request's `User-Agent`.
pub async fn client_name(mut request: Request, next: Next) -> Response {
    let headers = request.headers();
    let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let name = text(HEADER).filter(|name| !name.is_empty() && name.len() <= MAX_LENGTH);
    let agent = name.map(|name| match text(USER_AGENT.as_str()) {
        Some(browser) => format!("{name} ({browser})"),
        None => name.to_owned(),
    });
    if let Some(agent) = agent.and_then(|agent| HeaderValue::from_str(&agent).ok()) {
        request.headers_mut().insert(USER_AGENT, agent);
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::HeaderMap;
    use axum::middleware::from_fn;
    use axum::routing::get;
    use tower::ServiceExt;

    use super::*;

    async fn agent(name: Option<&str>) -> String {
        let show = |headers: HeaderMap| async move {
            headers[USER_AGENT].to_str().expect("text").to_owned()
        };
        let app = Router::new()
            .route("/", get(show))
            .layer(from_fn(client_name));
        let mut request = Request::get("/").header(USER_AGENT, "Browser/1");
        if let Some(name) = name {
            request = request.header(HEADER, name);
        }
        let request = request.body(Body::empty()).expect("request");
        let response = app.oneshot(request).await.expect("response");
        let body = to_bytes(response.into_body(), 1024).await.expect("body");
        String::from_utf8(body.to_vec()).expect("text")
    }

    #[tokio::test]
    async fn names_the_client() {
        assert_eq!(agent(None).await, "Browser/1");
        assert_eq!(agent(Some("Plugin/2")).await, "Plugin/2 (Browser/1)");
        assert_eq!(agent(Some(&"x".repeat(65))).await, "Browser/1");
    }
}
