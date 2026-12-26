//! Optional same-origin web app. Read the trusted build once, so a request only
//! selects an exact entry in the bundle and never becomes a filesystem path.
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::Response;
use sha2::{Digest, Sha256};

pub(crate) struct Web {
    index: Asset,
    policy: HeaderValue,
    assets: HashMap<String, Asset>,
}

struct Representation {
    bytes: Bytes,
    etag: HeaderValue,
    encoding: Option<&'static str>,
}

impl Representation {
    fn new(bytes: Bytes, encoding: Option<&'static str>) -> Self {
        let mut etag = String::with_capacity(66);
        etag.push('"');
        for byte in Sha256::digest(&bytes) {
            write!(etag, "{byte:02x}").expect("writing to a string cannot fail");
        }
        etag.push('"');
        Self {
            bytes,
            etag: HeaderValue::from_str(&etag).expect("hex is a valid header value"),
            encoding,
        }
    }
}

struct Asset {
    identity: Representation,
    brotli: Option<Representation>,
    gzip: Option<Representation>,
}

impl Asset {
    fn load(path: &Path) -> io::Result<Self> {
        Self::with_identity(path, fs::read(path)?.into())
    }

    fn with_identity(path: &Path, bytes: Bytes) -> io::Result<Self> {
        Ok(Self {
            identity: Representation::new(bytes, None),
            brotli: read_variant(path, "br")?,
            gzip: read_variant(path, "gzip")?,
        })
    }

    fn select(&self, headers: &HeaderMap) -> Option<&Representation> {
        let accepted = Accepted::read(headers);
        // Prefer Brotli, then gzip on equal quality. An identity fallback does not
        // compete with explicit encodings unless the client supplied its own weight.
        let identity = accepted
            .identity
            .unwrap_or_else(|| if accepted.wildcard == Some(0) { 0 } else { 1 });
        [
            (self.brotli.as_ref(), accepted.encoding(accepted.brotli)),
            (self.gzip.as_ref(), accepted.encoding(accepted.gzip)),
            (Some(&self.identity), identity),
        ]
        .into_iter()
        .filter_map(|(representation, quality)| Some((representation?, quality)))
        .filter(|(_, quality)| *quality > 0)
        .reduce(|first, second| if second.1 > first.1 { second } else { first })
        .map(|(representation, _)| representation)
    }
}

fn read_variant(path: &Path, encoding: &'static str) -> io::Result<Option<Representation>> {
    let mut name = path.as_os_str().to_owned();
    name.push(if encoding == "br" { ".br" } else { ".gz" });
    match fs::read(name) {
        Ok(bytes) => Ok(Some(Representation::new(bytes.into(), Some(encoding)))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[derive(Default)]
struct Accepted {
    brotli: Option<u16>,
    gzip: Option<u16>,
    identity: Option<u16>,
    wildcard: Option<u16>,
}

impl Accepted {
    fn read(headers: &HeaderMap) -> Self {
        let mut accepted = Self::default();
        for entry in headers
            .get_all(header::ACCEPT_ENCODING)
            .iter()
            .filter_map(|header| header.to_str().ok())
            .flat_map(|header| header.split(','))
        {
            let (name, quality) = entry
                .split_once(';')
                .map_or((entry, 1000), |(name, param)| (name, weight(param)));
            let slot = match name.trim().to_ascii_lowercase().as_str() {
                "br" => &mut accepted.brotli,
                "gzip" => &mut accepted.gzip,
                "identity" => &mut accepted.identity,
                "*" => &mut accepted.wildcard,
                _ => continue,
            };
            *slot = Some(slot.unwrap_or(0).max(quality));
        }
        accepted
    }

    fn encoding(&self, explicit: Option<u16>) -> u16 {
        explicit.or(self.wildcard).unwrap_or(0)
    }
}

fn weight(param: &str) -> u16 {
    param
        .trim()
        .split_once('=')
        .filter(|(name, _)| name.trim().eq_ignore_ascii_case("q"))
        .and_then(|(_, value)| quality(value.trim()))
        .unwrap_or(0)
}

fn quality(value: &str) -> Option<u16> {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    if fraction.len() > 3 || !fraction.bytes().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    match whole {
        "0" => Some(
            fraction
                .bytes()
                .zip([100, 10, 1])
                .map(|(digit, place)| u16::from(digit - b'0') * place)
                .sum(),
        ),
        "1" if fraction.bytes().all(|digit| digit == b'0') => Some(1000),
        _ => None,
    }
}

impl Web {
    pub(crate) fn load(directory: &str) -> io::Result<Self> {
        let root = Path::new(directory);
        let index = fs::read_to_string(root.join("index.html"))?;
        // Use the exact policy (including the theme script hash) generated by
        // rsbuild. A broken or development bundle must not silently lose its CSP.
        let policy = index
            .split_once(r#"<meta http-equiv="Content-Security-Policy" content=""#)
            .and_then(|(_, value)| value.split_once('"'))
            .map(|(value, _)| value)
            .filter(|value| value.starts_with("default-src 'self';"))
            .ok_or_else(|| io::Error::other("missing web content security policy"))?;
        let policy = HeaderValue::from_str(&format!("{policy}; frame-ancestors 'none'"))
            .map_err(io::Error::other)?;
        let mut assets = HashMap::new();
        for name in ["favicon.svg", "manifest.webmanifest", "service-worker.js"] {
            assets.insert(format!("/{name}"), Asset::load(&root.join(name))?);
        }
        for name in ["icons", "static"] {
            load_assets(&root.join(name), &format!("/{name}"), &mut assets)?;
        }
        Ok(Self {
            index: Asset::with_identity(&root.join("index.html"), index.into())?,
            policy,
            assets,
        })
    }

    pub(crate) fn mount<S: Clone + Send + Sync + 'static>(self, router: Router<S>) -> Router<S> {
        router.layer(from_fn_with_state(Arc::new(self), serve))
    }
}

fn load_assets(
    directory: &Path,
    prefix: &str,
    assets: &mut HashMap<String, Asset>,
) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| !name.starts_with('.')) else {
            continue;
        };
        let url = format!("{prefix}/{name}");
        let kind = entry.file_type()?;
        if kind.is_dir() {
            load_assets(&entry.path(), &url, assets)?;
        } else if kind.is_file() && mime(&url).is_some() {
            assets.insert(url, Asset::load(&entry.path())?);
        }
    }
    Ok(())
}

fn mime(path: &str) -> Option<&'static str> {
    Some(match path.rsplit_once('.')?.1 {
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        _ => return None,
    })
}

fn page(path: &str) -> bool {
    if path == "/index.html" {
        return true;
    }
    let first = path
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or_default();
    // The web router URL-encodes record ids, which can include dots and slashes.
    if matches!(first, "projects" | "labels" | "filters") {
        return true;
    }
    !matches!(
        first,
        "api"
            | "health"
            | ".well-known"
            | "mcp"
            | "authorize"
            | "token"
            | "register"
            | "callback"
            | "unlock"
            | "static"
            | "icons"
            | "docs"
            | "doc"
            | "ui"
    ) && !path.contains(['.', '%', '\\'])
}

async fn serve(State(web): State<Arc<Web>>, request: Request, next: Next) -> Response {
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return next.run(request).await;
    }
    let path = request.uri().path();
    let (asset, content_type, cache) = if let Some(asset) = web.assets.get(path) {
        let cache = if path.starts_with("/static/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        (
            asset,
            mime(path).unwrap_or("application/octet-stream"),
            cache,
        )
    } else if page(path) {
        (&web.index, "text/html; charset=utf-8", "no-cache")
    } else {
        return next.run(request).await;
    };
    let Some(representation) = asset.select(request.headers()) else {
        return Response::builder()
            .status(StatusCode::NOT_ACCEPTABLE)
            .header(header::VARY, "Accept-Encoding")
            .body(Body::empty())
            .expect("static headers");
    };
    let unchanged = matches_etag(request.headers(), &representation.etag);
    let status = if unchanged {
        StatusCode::NOT_MODIFIED
    } else {
        StatusCode::OK
    };
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache)
        .header(header::VARY, "Accept-Encoding")
        .header(header::ETAG, &representation.etag)
        .header(header::CONTENT_LENGTH, representation.bytes.len())
        .header(header::CONTENT_SECURITY_POLICY, &web.policy);
    if let Some(encoding) = representation.encoding {
        response = response.header(header::CONTENT_ENCODING, encoding);
    }
    let body = if unchanged || request.method() == Method::HEAD {
        Body::empty()
    } else {
        Body::from(representation.bytes.clone())
    };
    response
        .body(body)
        .expect("static headers and file metadata")
}

fn matches_etag(headers: &HeaderMap, etag: &HeaderValue) -> bool {
    let Ok(etag) = etag.to_str() else {
        return false;
    };
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .flat_map(|header| header.split(',').map(str::trim))
        .any(|value| value == "*" || value.strip_prefix("W/").unwrap_or(value) == etag)
}

#[cfg(test)]
#[path = "../../tests/helpers/web.rs"]
mod tests;
