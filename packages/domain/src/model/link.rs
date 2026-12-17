//! A reference to a remote record. It never authorizes a connection.
use serde::{Deserialize, Serialize};
use url::Url;

use crate::DomainError;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
pub enum LinkApp {
    Taskies,
    Habits,
    Milestones,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields)]
pub struct Link {
    pub app: LinkApp,
    pub server: String,
    pub id: String,
}

pub(super) fn serialize<S: serde::Serializer>(
    links: &[Link],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    links.serialize(serializer)
}

pub(super) fn deserialize<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Vec<Link>, D::Error> {
    let links = Vec::<Link>::deserialize(input)?;
    Link::check(&links).map_err(serde::de::Error::custom)?;
    Ok(links)
}

impl Link {
    pub(crate) fn check(links: &[Self]) -> Result<(), DomainError> {
        if links.len() > 32 {
            return Err(DomainError::invalid(
                "links",
                "at most 32 links are allowed",
            ));
        }
        for (index, link) in links.iter().enumerate() {
            if link.id.trim().is_empty()
                || link.id.chars().count() > 200
                || link.id.chars().any(char::is_control)
            {
                return Err(DomainError::invalid("links", "invalid record id"));
            }
            if !valid_server(&link.server) {
                return Err(DomainError::invalid("links", "invalid server address"));
            }
            if links[..index].contains(link) {
                return Err(DomainError::invalid("links", "duplicate record link"));
            }
        }
        Ok(())
    }
}

fn valid_server(server: &str) -> bool {
    if server.len() > 2048 || server.ends_with('/') {
        return false;
    }
    let Ok(url) = Url::parse(server) else {
        return false;
    };
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    (url.scheme() == "https" || (local && url.scheme() == "http"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.as_str().trim_end_matches('/') == server
}

#[cfg(test)]
mod tests;
