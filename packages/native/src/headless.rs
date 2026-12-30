//! The web app's commands for a page that runs without a Tauri window: Android's background sync
//! (`docs/sync.md`, "Android Background Sync") loads the web app in a web view of its own while the
//! app is closed. Commands take and answer JSON, with bytes in base64.

use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use tauri::async_runtime::block_on;
use tauri_plugin_http::reqwest::header::{HeaderMap, HeaderName, HeaderValue, ORIGIN};
use tauri_plugin_http::reqwest::redirect::Policy;
use tauri_plugin_http::reqwest::{Client, Method, Url};

use crate::store::{BlobBatch, Change, KINDS, ReadScope, Rows, Store, StoreError};

/// The origin of the page, the same as in the app's window.
pub const PAGE: &str = "http://tauri.localhost";

const CONNECT: Duration = Duration::from_secs(20);
/// Without a byte for this long, a request fails.
const IDLE: Duration = Duration::from_secs(60);
const REDIRECTS: usize = 10;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Write {
    change: Change,
    expected_tasks: Option<Rows>,
    blob_batch: Option<BlobBatch>,
    expected_revision: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadDevice {
    #[serde(default)]
    scope: ReadScope,
}

#[derive(Deserialize)]
struct NewSecret {
    id: String,
    secret: String,
}

#[derive(Deserialize)]
struct Blob {
    id: String,
}

#[derive(Deserialize)]
struct Blobs {
    ids: Vec<String>,
    batch: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewBlob {
    id: String,
    batch: Option<String>,
    expected_checksum: Option<String>,
    bytes: String,
}

#[derive(Deserialize)]
struct Key {
    entry: String,
    #[serde(default)]
    key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fetch {
    method: String,
    url: Url,
    headers: Vec<(String, String)>,
    body: Option<String>,
    max_redirections: Option<usize>,
}

#[derive(Serialize)]
struct Fetched {
    status: u16,
    url: String,
    headers: Vec<(String, String)>,
    body: String,
}

pub struct Headless {
    store: Store,
}

impl Headless {
    /// Opens the store in the app data folder `data`.
    pub fn open(data: &Path) -> Result<Self, StoreError> {
        let store = Store::open(&crate::store_path(data))?;
        Ok(Self { store })
    }

    /// Opens a snapshot reader for background reminder scheduling on an existing workspace.
    pub fn read_only(data: &Path) -> Result<Option<Self>, StoreError> {
        let path = crate::store_path(data);
        if !path.is_file() {
            return Ok(None);
        }
        let store = Store::read_only(&path)?;
        Ok(Some(Self { store }))
    }

    /// Whether there is any account to sync.
    pub fn has_accounts(&self) -> Result<bool, StoreError> {
        let records = self.store.load(&["accounts"])?;
        Ok(records.values().any(|accounts| !accounts.is_empty()))
    }

    /// Runs one command and blocks until its answer, as JSON. The error is for the page.
    pub fn invoke(&self, command: &str, args: &str) -> Result<String, String> {
        match command {
            "store_load" => json(&self.store.load(&KINDS).map_err(text)?),
            "store_load_device" => {
                let ReadDevice { scope } = parse(args)?;
                json(&self.store.device_snapshot(scope).map_err(text)?)
            }
            "store_create_secret" => {
                let NewSecret { id, secret } = parse(args)?;
                json(&self.store.create_secret(&id, &secret).map_err(text)?)
            }
            "store_write" => {
                let Write {
                    change,
                    expected_tasks,
                    blob_batch,
                    expected_revision,
                } = parse(args)?;
                json(
                    &self
                        .store
                        .write_sync(
                            change,
                            expected_tasks.as_ref(),
                            expected_revision,
                            blob_batch.as_ref(),
                        )
                        .map_err(text)?,
                )
            }
            "blob_get" => {
                let Blob { id } = parse(args)?;
                let bytes = self.store.blob(&id).map_err(text)?;
                json(&bytes.map(|bytes| STANDARD.encode(bytes)))
            }
            "blob_put" => {
                let NewBlob {
                    id,
                    batch,
                    expected_checksum,
                    bytes,
                } = parse(args)?;
                let bytes = STANDARD.decode(bytes).map_err(text)?;
                let result = match (batch, expected_checksum) {
                    (Some(batch), _) => self.store.stage_blob(&batch, &id, &bytes).map(|()| true),
                    (None, Some(checksum)) => self.store.cache_blob(&id, &bytes, &checksum),
                    (None, None) => self.store.put_blob(&id, &bytes).map(|()| true),
                };
                json(&result.map_err(text)?)
            }
            "blob_delete" => {
                let Blobs { ids, batch } = parse(args)?;
                let result = match batch {
                    Some(batch) => self.store.discard_blob_batch(&batch),
                    None => self.store.delete_blobs(&ids),
                };
                json(&result.map_err(text)?)
            }
            "blob_ids" => json(&self.store.blob_ids().map_err(text)?),
            "key_load" => {
                let Key { entry, .. } = parse(args)?;
                json(&block_on(crate::keys::key_load(entry))?)
            }
            "key_save" => {
                let Key { entry, key } = parse(args)?;
                json(&block_on(crate::keys::key_save(entry, key))?)
            }
            "key_remove" => {
                let Key { entry, .. } = parse(args)?;
                json(&block_on(crate::keys::key_remove(entry))?)
            }
            "fetch" => json(&block_on(fetch(parse(args)?))?),
            _ => Err(format!("The command `{command}` needs the open app.")),
        }
    }
}

fn text(error: impl ToString) -> String {
    error.to_string()
}

fn parse<'a, T: Deserialize<'a>>(args: &'a str) -> Result<T, String> {
    serde_json::from_str(args).map_err(text)
}

fn json(value: &impl Serialize) -> Result<String, String> {
    serde_json::to_string(value).map_err(text)
}

/// One request to a server the person added, as the HTTP plugin sends it for the open app.
async fn fetch(request: Fetch) -> Result<Fetched, String> {
    if !matches!(request.url.scheme(), "http" | "https") {
        return Err("Only HTTP requests leave the app.".to_owned());
    }
    let redirects = match request.max_redirections {
        Some(0) => Policy::none(),
        limit => Policy::limited(limit.unwrap_or(REDIRECTS)),
    };
    let client = Client::builder()
        .connect_timeout(CONNECT)
        .read_timeout(IDLE)
        .redirect(redirects)
        .build()
        .map_err(text)?;
    let mut headers = HeaderMap::new();
    for (name, value) in &request.headers {
        headers.append(
            HeaderName::from_str(name).map_err(text)?,
            HeaderValue::from_str(value).map_err(text)?,
        );
    }
    headers.insert(ORIGIN, HeaderValue::from_static(PAGE));
    let method = Method::from_str(&request.method).map_err(text)?;
    let mut builder = client.request(method, request.url).headers(headers);
    if let Some(body) = request.body {
        builder = builder.body(STANDARD.decode(body).map_err(text)?);
    }
    let response = builder.send().await.map_err(text)?;
    let status = response.status().as_u16();
    let url = response.url().to_string();
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            let value = String::from_utf8_lossy(value.as_bytes()).into_owned();
            (name.to_string(), value)
        })
        .collect();
    let body = STANDARD.encode(response.bytes().await.map_err(text)?);
    Ok(Fetched {
        status,
        url,
        headers,
        body,
    })
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use serde_json::{Value, json};

    use super::*;

    fn headless() -> Headless {
        Headless {
            store: Store::memory().expect("store"),
        }
    }

    fn call(app: &Headless, command: &str, args: Value) -> Result<Value, String> {
        app.invoke(command, &args.to_string())
            .map(|answer| serde_json::from_str(&answer).expect("JSON"))
    }

    /// Answers one request and returns what it received.
    fn serve(answer: &'static str) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let url = format!("http://{}/", listener.local_addr().expect("address"));
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("connection");
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while !request.ends_with(b"hello") {
                let read = stream.read(&mut buffer).expect("request");
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            stream.write_all(answer.as_bytes()).expect("answer");
            String::from_utf8(request).expect("text")
        });
        (url, server)
    }

    #[test]
    fn stores_records_and_files() {
        let app = headless();
        let change = json!({ "tasks": { "put": [{ "id": "a", "title": "One" }] } });
        call(&app, "store_write", json!({ "change": change })).expect("write");
        let records = call(&app, "store_load", json!({})).expect("load");
        assert_eq!(records["tasks"], json!([{ "id": "a", "title": "One" }]));

        call(&app, "blob_put", json!({ "id": "f", "bytes": "AP8=" })).expect("put");
        assert_eq!(app.store.blob("f").expect("blob"), Some(vec![0, 255]));
        assert_eq!(
            call(&app, "blob_get", json!({ "id": "f" })),
            Ok(json!("AP8="))
        );
        assert_eq!(
            call(&app, "blob_get", json!({ "id": "x" })),
            Ok(Value::Null)
        );
        call(&app, "blob_delete", json!({ "ids": ["f"] })).expect("delete");
        assert_eq!(call(&app, "blob_ids", json!({})), Ok(json!([])));
    }

    #[test]
    fn knows_whether_there_is_an_account() {
        let app = headless();
        assert!(!app.has_accounts().expect("load"));
        let change = json!({ "accounts": { "put": [{ "id": "a" }] } });
        call(&app, "store_write", json!({ "change": change })).expect("write");
        assert!(app.has_accounts().expect("load"));
    }

    #[test]
    fn sends_requests_with_the_origin_of_the_app() {
        crate::tls::install();
        let (url, server) =
            serve("HTTP/1.1 201 Created\r\nx-seq: 4\r\ncontent-length: 2\r\n\r\nok");
        let request = json!({
            "method": "POST",
            "url": url,
            "headers": [["authorization", "Bearer token"]],
            "body": STANDARD.encode("hello"),
        });
        let answer = call(&headless(), "fetch", request).expect("answer");
        assert_eq!(answer["status"], 201);
        assert_eq!(answer["url"], url);
        assert_eq!(answer["body"], STANDARD.encode("ok"));
        assert!(
            answer["headers"]
                .as_array()
                .expect("headers")
                .contains(&json!(["x-seq", "4"]))
        );
        let sent = server.join().expect("server").to_lowercase();
        assert!(sent.starts_with("post / "));
        assert!(sent.contains("authorization: bearer token"));
        assert!(sent.contains("origin: http://tauri.localhost"));
    }

    #[test]
    fn follows_no_redirect_when_told_not_to() {
        crate::tls::install();
        let (url, server) = serve(
            "HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\n\r\n",
        );
        let request = json!({
            "method": "POST",
            "url": url,
            "headers": [],
            "body": STANDARD.encode("hello"),
            "maxRedirections": 0,
        });
        let answer = call(&headless(), "fetch", request).expect("answer");
        assert_eq!(answer["status"], 302);
        server.join().expect("server");
    }

    #[test]
    fn refuses_other_schemes_and_commands() {
        let request = json!({ "method": "GET", "url": "file:///etc/hosts", "headers": [] });
        assert!(call(&headless(), "fetch", request).is_err());
        assert!(call(&headless(), "plugin:davx|tasks", json!({})).is_err());
    }
}
