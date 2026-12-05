//! The desktop MCP server (`docs/mcp.md`, "Desktop"): AI apps on this computer reach the tasks
//! on this device, also local-only, CalDAV, and end-to-end encrypted ones the server cannot read.
//!
//! When the person turns it on in Settings, the app listens on `127.0.0.1` at a random port with
//! a random token, and writes both to `mcp.json` in its data folder (readable only by the
//! person's account). Each request goes to the web app as an `mcp-request` event; the web app
//! runs the shared tools (`taskies-tools`, as WebAssembly) against its records, commits the
//! changes like any edit (undo, sync outbox), and answers with `mcp_reply`. `taskies --mcp` is a
//! stdio bridge to that server for clients that start a command (`bridge`).

use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::mpsc::{Sender, channel};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// The event that carries a request to the web app.
pub const REQUEST: &str = "mcp-request";

/// The file that tells the stdio bridge where the server listens.
pub const FILE: &str = "mcp.json";

/// How long a request waits for the web app.
const WAIT: Duration = Duration::from_secs(60);

/// Largest request body.
const MAX_BODY: usize = 1 << 20;

/// Where the server listens, as written to `mcp.json`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Address {
    pub port: u16,
    pub token: String,
}

/// What Settings shows once the server runs: the address, and the command that starts the
/// stdio bridge (`--mcp`) for clients that launch one.
#[derive(Clone, Debug, Serialize)]
pub struct Started {
    pub port: u16,
    pub token: String,
    pub command: String,
}

impl Started {
    fn new(address: &Address) -> Self {
        // An AppImage runs from a temporary mount; `APPIMAGE` names the file that stays.
        let command = std::env::var("APPIMAGE")
            .ok()
            .or_else(|| {
                std::env::current_exe()
                    .ok()
                    .map(|path| path.display().to_string())
            })
            .unwrap_or_else(|| "taskies-native".to_owned());
        Self {
            port: address.port,
            token: address.token.clone(),
            command,
        }
    }
}

/// A request for the web app.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: u64,
    body: Value,
}

/// The running server and the requests waiting for the web app.
#[derive(Default)]
pub struct Server {
    running: Mutex<Option<Running>>,
    waiting: Mutex<HashMap<u64, Sender<Option<Value>>>>,
}

struct Running {
    server: std::sync::Arc<tiny_http::Server>,
    address: Address,
}

/// A random token: 32 bytes, hex.
fn token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Writes `mcp.json` so only the person's account can read it.
fn write_address(path: &Path, address: &Address) -> std::io::Result<()> {
    // A new file, so the mode below applies even when an older one was readable by others.
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let json = serde_json::to_vec(address).map_err(std::io::Error::other)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(&json)
}

fn file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|folder| folder.join(FILE))
        .map_err(|error| error.to_string())
}

/// Starts the server, or returns the running one's address.
#[tauri::command]
pub fn mcp_start<R: Runtime>(
    app: AppHandle<R>,
    server: State<'_, Server>,
) -> Result<Started, String> {
    let mut running = server
        .running
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(current) = running.as_ref() {
        return Ok(Started::new(&current.address));
    }
    let http = tiny_http::Server::http("127.0.0.1:0").map_err(|error| error.to_string())?;
    let port = http
        .server_addr()
        .to_ip()
        .map(|address| address.port())
        .ok_or("The server has no port.")?;
    let address = Address {
        port,
        token: token()?,
    };
    write_address(&file(&app)?, &address).map_err(|error| error.to_string())?;
    let http = std::sync::Arc::new(http);
    let serving = http.clone();
    let token = address.token.clone();
    std::thread::spawn(move || {
        for request in serving.incoming_requests() {
            let app = app.clone();
            let token = token.clone();
            std::thread::spawn(move || respond(&app, &token, request));
        }
    });
    tracing::info!(port, "native.mcp.started");
    *running = Some(Running {
        server: http,
        address: address.clone(),
    });
    Ok(Started::new(&address))
}

/// Stops the server and removes `mcp.json`.
#[tauri::command]
pub fn mcp_stop<R: Runtime>(app: AppHandle<R>, server: State<'_, Server>) -> Result<(), String> {
    let mut running = server
        .running
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(current) = running.take() {
        current.server.unblock();
        tracing::info!("native.mcp.stopped");
    }
    match std::fs::remove_file(file(&app)?) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}

/// The web app's answer to a request: a JSON-RPC response, or `null` for a notification.
#[tauri::command]
pub fn mcp_reply(server: State<'_, Server>, id: u64, reply: Option<Value>) {
    let sender = server
        .waiting
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&id);
    if let Some(sender) = sender {
        // The request may have timed out meanwhile; then nobody listens.
        let _ = sender.send(reply);
    }
}

/// What a request asks of the server, after the checks that do not need the web app.
#[derive(Debug, PartialEq)]
enum Check {
    Pass,
    Refuse(u16, &'static str),
}

/// Only `POST /mcp` with the token, and never from a web page: a browser sends `Origin`, and a
/// page that rebinds a name to 127.0.0.1 sends its own `Host`.
fn check(method: &str, url: &str, headers: &[(String, String)], token: &str) -> Check {
    let header = |name: &str| {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    };
    if url != "/mcp" {
        return Check::Refuse(404, "Not found.");
    }
    if method != "POST" {
        return Check::Refuse(405, "Use POST.");
    }
    if header("origin").is_some() {
        return Check::Refuse(403, "Requests from web pages are not allowed.");
    }
    let host = header("host").unwrap_or("");
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    if !matches!(name, "127.0.0.1" | "localhost") {
        return Check::Refuse(403, "Use 127.0.0.1.");
    }
    let expected = format!("Bearer {token}");
    let given = header("authorization").unwrap_or("");
    // Compare in constant time, so the token cannot be guessed a byte at a time.
    let same = given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0;
    if !same {
        return Check::Refuse(401, "The token is missing or wrong.");
    }
    Check::Pass
}

fn respond<R: Runtime>(app: &AppHandle<R>, token: &str, mut request: tiny_http::Request) {
    let headers: Vec<(String, String)> = request
        .headers()
        .iter()
        .map(|header| (header.field.to_string(), header.value.to_string()))
        .collect();
    let method = request.method().to_string();
    let url = request.url().to_owned();
    let (status, body) = match check(&method, &url, &headers, token) {
        Check::Refuse(status, message) => (status, Some(message.to_owned())),
        Check::Pass => {
            let mut bytes = Vec::new();
            let read = request
                .as_reader()
                .take(MAX_BODY as u64 + 1)
                .read_to_end(&mut bytes);
            match (read, serde_json::from_slice::<Value>(&bytes)) {
                (Ok(size), _) if size > MAX_BODY => (413, Some("The body is too large.".to_owned())),
                (Ok(_), Ok(body)) => forward(app, body),
                _ => (
                    400,
                    Some(
                        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"The body is not valid JSON."}}"#
                            .to_owned(),
                    ),
                ),
            }
        }
    };
    let mut response =
        tiny_http::Response::from_string(body.unwrap_or_default()).with_status_code(status);
    if (status == 200 || status == 400)
        && let Ok(header) = tiny_http::Header::from_bytes("Content-Type", "application/json")
    {
        response = response.with_header(header);
    }
    if let Err(error) = request.respond(response) {
        tracing::warn!(error = %error, "native.mcp.respond.failed");
    }
}

/// Hands a request to the web app and waits for its answer.
fn forward<R: Runtime>(app: &AppHandle<R>, body: Value) -> (u16, Option<String>) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (sender, receiver) = channel();
    let server = app.state::<Server>();
    server
        .waiting
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(id, sender);
    if let Err(error) = app.emit(REQUEST, Request { id, body }) {
        tracing::warn!(error = %error, "native.mcp.emit.failed");
    }
    let answer = receiver.recv_timeout(WAIT);
    server
        .waiting
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&id);
    match answer {
        Ok(Some(reply)) => (200, Some(reply.to_string())),
        Ok(None) => (202, None),
        Err(_) => (503, Some("Taskies did not answer in time.".to_owned())),
    }
}

/// The app's data folder without starting the app (the stdio bridge): the same folder Tauri
/// uses for the identifier `app.taskies`.
fn data_folder() -> Option<PathBuf> {
    dirs::data_dir().map(|folder| folder.join("app.taskies"))
}

/// A JSON-RPC error for the stdio client, answering `message` when it had an id.
fn bridge_error(message: &Value, text: &str) -> Option<Value> {
    let id = message.get("id")?.clone();
    Some(serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32603, "message": text },
    }))
}

/// One HTTP/1.1 POST to the desktop server; the answer's body, or `None` for 202.
fn post(address: &Address, body: &str) -> Result<Option<String>, String> {
    let mut stream =
        TcpStream::connect(("127.0.0.1", address.port)).map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(WAIT + Duration::from_secs(5)))
        .map_err(|error| error.to_string())?;
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        address.port,
        address.token,
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| error.to_string())?;
    let mut answer = String::new();
    stream
        .read_to_string(&mut answer)
        .map_err(|error| error.to_string())?;
    let (head, rest) = answer
        .split_once("\r\n\r\n")
        .ok_or("The answer has no body.")?;
    let status = head.split_whitespace().nth(1).unwrap_or("");
    match status {
        "200" => Ok(Some(rest.to_owned())),
        "202" => Ok(None),
        other => Err(format!("Taskies answered {other}: {rest}")),
    }
}

/// `taskies --mcp`: reads JSON-RPC messages from stdin, one per line, sends each to the running
/// app's desktop server, and writes the answers to stdout.
pub fn bridge() -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            writeln!(
                stdout,
                r#"{{"jsonrpc":"2.0","id":null,"error":{{"code":-32700,"message":"The line is not valid JSON."}}}}"#
            )?;
            stdout.flush()?;
            continue;
        };
        let address = data_folder()
            .map(|folder| folder.join(FILE))
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice::<Address>(&bytes).ok());
        let answer = match address {
            None => bridge_error(
                &message,
                "Taskies is not open, or AI apps are off. Open Taskies and turn on AI apps in Settings.",
            )
            .map(|value| value.to_string()),
            Some(address) => match post(&address, &line) {
                Ok(body) => body,
                Err(error) => {
                    bridge_error(&message, &format!("Taskies could not be reached: {error}"))
                        .map(|value| value.to_string())
                }
            },
        };
        if let Some(answer) = answer {
            writeln!(stdout, "{answer}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn lets_only_local_posts_with_the_token_through() {
        let good = headers(&[
            ("Host", "127.0.0.1:4100"),
            ("Authorization", "Bearer secret"),
        ]);
        assert_eq!(check("POST", "/mcp", &good, "secret"), Check::Pass);
        assert_eq!(
            check("GET", "/mcp", &good, "secret"),
            Check::Refuse(405, "Use POST.")
        );
        assert!(matches!(
            check("POST", "/other", &good, "secret"),
            Check::Refuse(404, _)
        ));

        let wrong = headers(&[
            ("Host", "127.0.0.1:4100"),
            ("Authorization", "Bearer secreT"),
        ]);
        assert!(matches!(
            check("POST", "/mcp", &wrong, "secret"),
            Check::Refuse(401, _)
        ));
        let none = headers(&[("Host", "localhost:4100")]);
        assert!(matches!(
            check("POST", "/mcp", &none, "secret"),
            Check::Refuse(401, _)
        ));

        let page = headers(&[
            ("Host", "127.0.0.1:4100"),
            ("Origin", "https://evil.example"),
            ("Authorization", "Bearer secret"),
        ]);
        assert!(matches!(
            check("POST", "/mcp", &page, "secret"),
            Check::Refuse(403, _)
        ));
        let rebound = headers(&[
            ("Host", "evil.example:4100"),
            ("Authorization", "Bearer secret"),
        ]);
        assert!(matches!(
            check("POST", "/mcp", &rebound, "secret"),
            Check::Refuse(403, _)
        ));
    }

    #[test]
    fn tokens_are_random_hex() {
        let one = token().expect("token");
        assert_eq!(one.len(), 64);
        assert!(one.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(one, token().expect("token"));
    }

    #[test]
    fn bridge_errors_answer_requests_but_not_notifications() {
        let request = serde_json::json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/list" });
        let answer = bridge_error(&request, "closed").expect("an answer");
        assert_eq!(answer["id"], 7);
        assert_eq!(answer["error"]["message"], "closed");
        let notice = serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert_eq!(bridge_error(&notice, "closed"), None);
    }

    #[test]
    fn writes_the_address_for_the_owner_only() {
        let folder = std::env::temp_dir().join(format!("taskies-mcp-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("folder");
        let path = folder.join(FILE);
        write_address(
            &path,
            &Address {
                port: 4100,
                token: "t".to_owned(),
            },
        )
        .expect("write");
        let read: Address =
            serde_json::from_slice(&std::fs::read(&path).expect("read")).expect("json");
        assert_eq!(read.port, 4100);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&folder).expect("cleanup");
    }
}
