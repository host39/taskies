//! The server operator supplies this file on disk. Provider credentials stay in the API process.

use axum::http::HeaderValue;
use serde::{Deserialize, Serialize};
use taskies_database::EnvParser;
use url::Url;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum AssistantKind {
    Anthropic,
    Compatible,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssistantConfig {
    pub kind: AssistantKind,
    pub name: String,
    pub model: String,
    pub endpoint: Url,
    pub key: Option<HeaderValue>,
    /// Most requests of an account in an hour (`ASSISTANT_REQUESTS_PER_HOUR`).
    pub requests: u32,
}

/// Room for 20 messages that each take every step the app allows.
const REQUESTS: u32 = 240;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileConfig {
    version: u8,
    kind: AssistantKind,
    name: String,
    model: String,
    base_url: Option<String>,
    api_key: Option<String>,
}

pub(super) fn parse(parser: &mut EnvParser<'_>) -> Option<AssistantConfig> {
    let requests = parser.parse_or("ASSISTANT_REQUESTS_PER_HOUR", REQUESTS);
    if requests == 0 {
        parser.reject("ASSISTANT_REQUESTS_PER_HOUR");
    }
    let file = parser.optional("ASSISTANT_CONFIG_FILE")?;
    match read(&file, requests) {
        Ok(config) => Some(config),
        Err(problem) => {
            parser.reject(problem);
            None
        }
    }
}

fn read(file: &str, requests: u32) -> Result<AssistantConfig, &'static str> {
    let bytes = std::fs::read(file).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "ASSISTANT_CONFIG_FILE: file does not exist",
        std::io::ErrorKind::PermissionDenied => "ASSISTANT_CONFIG_FILE: permission denied",
        _ => "ASSISTANT_CONFIG_FILE: could not read file",
    })?;
    if bytes.len() > 64 * 1024 {
        return Err("ASSISTANT_CONFIG_FILE: file exceeds 64 KiB");
    }
    let file =
        serde_json::from_slice::<FileConfig>(&bytes).map_err(|error| match error.classify() {
            serde_json::error::Category::Data => {
                "ASSISTANT_CONFIG_FILE: invalid JSON fields or types"
            }
            _ => "ASSISTANT_CONFIG_FILE: incomplete or malformed JSON",
        })?;
    validate(file, requests)
}

const INVALID_URL: &str = "ASSISTANT_CONFIG_FILE: invalid baseUrl";
const INVALID_KEY: &str = "ASSISTANT_CONFIG_FILE: invalid apiKey";

fn validate(file: FileConfig, requests: u32) -> Result<AssistantConfig, &'static str> {
    if file.version != 1 {
        return Err("ASSISTANT_CONFIG_FILE: unsupported version");
    }
    if file.name.trim().is_empty() || file.name.len() > 120 {
        return Err("ASSISTANT_CONFIG_FILE: invalid name");
    }
    if file.model.trim().is_empty() || file.model.len() > 160 {
        return Err("ASSISTANT_CONFIG_FILE: invalid model");
    }
    let base = file.base_url.as_deref().unwrap_or(match file.kind {
        AssistantKind::Anthropic => "https://api.anthropic.com/v1",
        AssistantKind::Compatible => "https://api.openai.com/v1",
    });
    let mut endpoint = Url::parse(base).map_err(|_| INVALID_URL)?;
    if !matches!(endpoint.scheme(), "https" | "http")
        || endpoint.host().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err(INVALID_URL);
    }
    let key = file
        .api_key
        .map(|value| {
            let value = value.trim();
            if value.is_empty() {
                return Err(INVALID_KEY);
            }
            let mut key = HeaderValue::from_str(value).map_err(|_| INVALID_KEY)?;
            key.set_sensitive(true);
            Ok(key)
        })
        .transpose()?;
    if key.is_none() && file.kind == AssistantKind::Anthropic {
        return Err("ASSISTANT_CONFIG_FILE: apiKey required for Anthropic");
    }
    let loopback = matches!(
        endpoint.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]")
    );
    if key.is_some() && endpoint.scheme() != "https" && !loopback {
        return Err("ASSISTANT_CONFIG_FILE: baseUrl must use HTTPS when apiKey is set");
    }
    {
        let mut path = endpoint.path_segments_mut().map_err(|()| INVALID_URL)?;
        path.pop_if_empty();
        match file.kind {
            AssistantKind::Anthropic => {
                path.push("messages");
            }
            AssistantKind::Compatible => {
                path.push("chat").push("completions");
            }
        }
    }
    Ok(AssistantConfig {
        kind: file.kind,
        name: file.name,
        model: file.model,
        endpoint,
        key,
        requests,
    })
}
