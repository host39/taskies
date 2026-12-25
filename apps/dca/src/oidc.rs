//! The loopback redirect of OpenID Connect sign-in (RFC 8252 section 7.3, `docs/sync.md`, "OpenID
//! Connect in the apps"): the web app opens the provider in the system browser with the redirect
//! URI `http://127.0.0.1:<port>/callback`, and this listener takes the one request that comes back,
//! hands its URL to the web app (event `oidc-return`), shows the window, and stops. The web app
//! checks the answer against the flow it started and redeems the code with its PKCE verifier.
//!
//! One listener at a time: a new sign-in stops the one before. A listener nobody answers stops
//! after 15 minutes, the web app's limit for a flow.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Runtime, State};

/// The event with the loopback request's URL (`apps/web/src/sync/return.ts`).
const EVENT: &str = "oidc-return";

/// The path of the redirect URI.
const PATH: &str = "/callback";

/// How long a listener waits for the browser.
const WAIT: Duration = Duration::from_secs(15 * 60);

/// The page the browser shows once Taskies has the answer.
const PAGE: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Taskies | Signing In</title>
<style>
body { font-family: system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #fafafa; color: #202020; }
main { max-width: 22rem; padding: 1.5rem; text-align: center; }
@media (prefers-color-scheme: dark) { body { background: #1e1e1e; color: #f0f0f0; } }
</style>
</head>
<body>
<main>
<h1>Back to Taskies</h1>
<p>Taskies finishes signing in. You can close this tab.</p>
</main>
</body>
</html>
"#;

/// The listener waiting for the browser, if any.
#[derive(Default)]
pub struct Listener(Mutex<Option<Arc<tiny_http::Server>>>);

/// Starts listening on a free loopback port and returns the port.
#[tauri::command]
pub fn oidc_listen<R: Runtime>(
    app: AppHandle<R>,
    listener: State<'_, Listener>,
) -> Result<u16, String> {
    let http = tiny_http::Server::http("127.0.0.1:0").map_err(|error| error.to_string())?;
    let port = http
        .server_addr()
        .to_ip()
        .map(|address| address.port())
        .ok_or("The listener has no port.")?;
    let http = Arc::new(http);
    let previous = listener
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .replace(http.clone());
    if let Some(previous) = previous {
        previous.unblock();
    }
    std::thread::spawn(move || {
        if let Some(url) = wait(&http, port) {
            if let Err(error) = app.emit(EVENT, url) {
                tracing::warn!(error = %error, "native.oidc.emit.failed");
            }
            taskies_native::show(&app);
        }
    });
    tracing::info!(port, "native.oidc.listening");
    Ok(port)
}

/// Answers requests until the redirect arrives, the listener is replaced, or the wait ends.
/// Returns the redirect's URL.
fn wait(http: &tiny_http::Server, port: u16) -> Option<String> {
    let deadline = Instant::now() + WAIT;
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        let request = match http.recv_timeout(left) {
            Ok(Some(request)) => request,
            // Timed out, or unblocked by a newer sign-in.
            Ok(None) | Err(_) => return None,
        };
        let url = redirect(request.method(), request.url(), port);
        let response = match url {
            Some(_) => html(PAGE, 200),
            None => html("Not found", 404),
        };
        if let Err(error) = request.respond(response) {
            tracing::warn!(error = %error, "native.oidc.respond.failed");
        }
        if url.is_some() {
            return url;
        }
    }
}

/// The full redirect URL when `method` and `target` are the provider's answer; other requests
/// (a favicon) are not.
fn redirect(method: &tiny_http::Method, target: &str, port: u16) -> Option<String> {
    let path = target.split('?').next().unwrap_or_default();
    (*method == tiny_http::Method::Get && path == PATH)
        .then(|| format!("http://127.0.0.1:{port}{target}"))
}

fn html(body: &str, status: u16) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    let mut response = tiny_http::Response::from_string(body).with_status_code(status);
    for (name, value) in [
        ("Content-Type", "text/html; charset=utf-8"),
        ("Cache-Control", "no-store"),
        ("Referrer-Policy", "no-referrer"),
        (
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'",
        ),
    ] {
        if let Ok(header) = tiny_http::Header::from_bytes(name, value) {
            response = response.with_header(header);
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    use super::*;

    #[test]
    fn takes_only_the_callback() {
        let get = tiny_http::Method::Get;
        assert_eq!(
            redirect(&get, "/callback?code=abc&state=xyz", 4242).as_deref(),
            Some("http://127.0.0.1:4242/callback?code=abc&state=xyz")
        );
        assert_eq!(redirect(&get, "/favicon.ico", 4242), None);
        assert_eq!(redirect(&get, "/callbackx?code=abc", 4242), None);
        assert_eq!(
            redirect(&tiny_http::Method::Post, "/callback?code=abc", 4242),
            None
        );
    }

    fn request(port: u16, path: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .expect("write");
        let mut answer = String::new();
        stream.read_to_string(&mut answer).expect("read");
        answer
    }

    #[test]
    fn waits_past_other_requests_for_the_redirect() {
        let http = tiny_http::Server::http("127.0.0.1:0").expect("listen");
        let port = http.server_addr().to_ip().expect("ip").port();
        let browser = std::thread::spawn(move || {
            let favicon = request(port, "/favicon.ico");
            let callback = request(port, "/callback?code=abc&state=xyz");
            (favicon, callback)
        });
        let url = wait(&http, port);
        let (favicon, callback) = browser.join().expect("browser");
        assert_eq!(
            url.as_deref(),
            Some(format!("http://127.0.0.1:{port}/callback?code=abc&state=xyz").as_str())
        );
        assert!(favicon.starts_with("HTTP/1.1 404"));
        assert!(callback.starts_with("HTTP/1.1 200"));
        assert!(callback.contains("You can close this tab."));
    }

    #[test]
    fn stops_when_unblocked() {
        let http = Arc::new(tiny_http::Server::http("127.0.0.1:0").expect("listen"));
        let waiting = http.clone();
        let handle = std::thread::spawn(move || wait(&waiting, 1));
        http.unblock();
        assert_eq!(handle.join().expect("join"), None);
    }
}
