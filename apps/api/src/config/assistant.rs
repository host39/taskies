//! The server operator supplies this file on disk. Provider credentials stay in the API process.

use axum::http::HeaderValue;
use serde::{Deserialize, Serialize};
use taskies_database::EnvParser;
use url::Url;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum AssistantKind {
    Anthropic,
    #[serde(alias = "openai")]
    Compatible,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssistantConfig {
    pub kind: AssistantKind,
    pub name: String,
    pub model: String,
    pub endpoint: Url,
    pub key: Option<HeaderValue>,
}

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
    let file = parser.optional("ASSISTANT_CONFIG_FILE")?;
    let config = std::fs::read(file)
        .ok()
        .filter(|bytes| bytes.len() <= 64 * 1024)
        .and_then(|bytes| serde_json::from_slice::<FileConfig>(&bytes).ok())
        .and_then(validate);
    if config.is_none() {
        parser.reject("ASSISTANT_CONFIG_FILE");
    }
    config
}

fn validate(file: FileConfig) -> Option<AssistantConfig> {
    let base = file.base_url.as_deref().unwrap_or(match file.kind {
        AssistantKind::Anthropic => "https://api.anthropic.com/v1",
        AssistantKind::Compatible => "https://api.openai.com/v1",
    });
    let mut endpoint = Url::parse(base).ok()?;
    if file.version != 1
        || file.name.trim().is_empty()
        || file.name.len() > 120
        || file.model.trim().is_empty()
        || file.model.len() > 160
        || !matches!(endpoint.scheme(), "https" | "http")
        || endpoint.host().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return None;
    }
    let key = match file.api_key {
        Some(value) if !value.trim().is_empty() => {
            let mut key = HeaderValue::from_str(value.trim()).ok()?;
            key.set_sensitive(true);
            Some(key)
        }
        Some(_) => return None,
        None => None,
    };
    if key.is_none() && file.kind == AssistantKind::Anthropic {
        return None;
    }
    let loopback = matches!(
        endpoint.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]")
    );
    if key.is_some() && endpoint.scheme() != "https" && !loopback {
        return None;
    }
    {
        let mut path = endpoint.path_segments_mut().ok()?;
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
    Some(AssistantConfig {
        kind: file.kind,
        name: file.name,
        model: file.model,
        endpoint,
        key,
    })
}
