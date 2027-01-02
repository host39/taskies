//! Request deadline: a request whose handler, including reading its body, takes longer than
//! [`REQUEST_TIMEOUT`] ([`TRANSFER_TIMEOUT`] for attachment transfers, backups and restores)
//! gets `408 Request Timeout` and its handler is cancelled.
//!
//! The deadline ends when the response head is ready, so a streamed response body is not cut off.
//! The server bounds the time to send headers itself (`apps/api` `helpers::serve`).

use std::time::Duration;

use axum::extract::Request;
use axum::http::{Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error_handler::HttpError;

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Allow more time for transfers and backup work.
pub const TRANSFER_TIMEOUT: Duration = Duration::from_secs(10 * 60);

fn limit(request: &Request) -> Duration {
    let Some(path) = request.uri().path().strip_prefix("/api/v1/") else {
        return REQUEST_TIMEOUT;
    };
    let parts: Vec<_> = path.split('/').collect();
    match (request.method(), parts.as_slice()) {
        (&Method::GET | &Method::PUT, ["attachments", _])
        | (&Method::POST, ["backups"] | ["backups", _, "restore"]) => TRANSFER_TIMEOUT,
        _ => REQUEST_TIMEOUT,
    }
}

pub async fn deadline(request: Request, next: Next) -> Response {
    match tokio::time::timeout(limit(&request), next.run(request)).await {
        Ok(response) => response,
        Err(_) => HttpError::status(
            StatusCode::REQUEST_TIMEOUT,
            "The request took too long",
            "REQUEST_TIMEOUT",
        )
        .into_response(),
    }
}

#[cfg(test)]
#[path = "../tests/unit/deadline.rs"]
mod tests;
