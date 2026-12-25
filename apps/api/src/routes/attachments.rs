//! Attachment file routes (`docs/sync.md`, "Attachments"), behind rsauth's guard. The metadata
//! syncs as `attachments` records through `POST /api/v1/sync`; these routes move the bytes of
//! the caller's own attachments only.
//!
//! Files are never served for display: every download is `Content-Disposition: attachment`,
//! with `X-Content-Type-Options: nosniff` and a sandboxing CSP, and types a browser would run
//! (HTML, SVG, XML, scripts) are sent as `application/octet-stream`.

use std::error::Error as _;

use axum::Json;
use axum::body::{Body, to_bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use http_body_util::LengthLimitError;
use taskies_contracts::{CHECKSUM_HEADER, DetailsResponse, ErrorResponse, UploadedAttachment};
use taskies_core::{DomainError, TOO_LARGE, max_upload};
use taskies_domain::attachment::{MAX_SIZE, UNKNOWN_MIME};
use taskies_middleware::{Caller, HttpError, PathParams, Session};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use crate::config::AppState;

/// The upload reads its body as it arrives, so mount these behind a guard that streams.
pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(upload, download, delete))
}

/// Stores the file of an attachment record the caller already synced. The body is the raw file;
/// its size and SHA-256 must match the record (and `X-Content-SHA256`, when sent). The file of an
/// encrypted record must be encrypted, and may be larger by what the encryption adds.
#[utoipa::path(
    put,
    path = "/v1/attachments/{id}",
    tag = "attachments",
    security(("bearerAuth" = [])),
    params(
        ("id" = String, Path, description = "The attachment record's id"),
        ("X-Content-SHA256" = Option<String>, Header, description = "SHA-256 of the body, hexadecimal"),
    ),
    request_body(content = Vec<u8>, content_type = "application/octet-stream"),
    responses(
        (status = OK, description = "The file is stored", body = DetailsResponse<UploadedAttachment>),
        (status = BAD_REQUEST, description = "Size or SHA-256 differ from the record (`CHECKSUM_MISMATCH`)", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = NOT_FOUND, description = "No live attachment record with this id (`ENTITY_NOT_FOUND`)", body = ErrorResponse),
        (status = PAYLOAD_TOO_LARGE, description = "The file is over 25 MiB (`ATTACHMENT_TOO_LARGE`)", body = ErrorResponse),
        (status = INSUFFICIENT_STORAGE, description = "The upload would pass the caller's quota (`QUOTA_EXCEEDED`)", body = ErrorResponse),
    )
)]
pub async fn upload(
    State(state): State<AppState>,
    caller: Caller,
    session: Session,
    PathParams(id): PathParams<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<DetailsResponse<UploadedAttachment>>, HttpError> {
    let limit = usize::try_from(max_upload()).unwrap_or(usize::MAX);
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse::<u64>().ok());
    if declared.is_some_and(|length| length > max_upload()) {
        return Err(too_large());
    }
    let bytes = to_bytes(body, limit).await.map_err(|error| {
        if error
            .source()
            .is_some_and(|source| source.is::<LengthLimitError>())
        {
            too_large()
        } else {
            HttpError::from(DomainError::validation("The upload was interrupted."))
        }
    })?;
    session.check(&state.auth).await?;
    let checksum = headers
        .get(CHECKSUM_HEADER)
        .and_then(|value| value.to_str().ok());
    let uploaded = state
        .attachments
        .upload(caller.user_id, &id, bytes, checksum)
        .await?;
    tracing::info!(user_id = %caller.user_id, size = uploaded.size, "api.attachments.uploaded");
    Ok(Json(DetailsResponse {
        data: UploadedAttachment {
            id: uploaded.id,
            size: uploaded.size,
            sha256: uploaded.sha256,
        },
    }))
}

/// Streams the file of one of the caller's attachments, always as a download.
#[utoipa::path(
    get,
    path = "/v1/attachments/{id}",
    tag = "attachments",
    security(("bearerAuth" = [])),
    params(("id" = String, Path, description = "The attachment record's id")),
    responses(
        (status = OK, description = "The file, as a download", content_type = "application/octet-stream", body = Vec<u8>),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = NOT_FOUND, description = "No live record, or its file is not uploaded yet (`ENTITY_NOT_FOUND`)", body = ErrorResponse),
    )
)]
pub async fn download(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(id): PathParams<String>,
) -> Result<Response, HttpError> {
    let (attachment, blob) = state.attachments.download(caller.user_id, &id).await?;
    let mut response = Body::from_stream(blob.body).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, served_type(&attachment.mime_type));
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(blob.size));
    headers.insert(header::CONTENT_DISPOSITION, disposition(&attachment.name));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    Ok(response)
}

/// Deletes the file of one of the caller's attachments (the record goes through sync).
#[utoipa::path(
    delete,
    path = "/v1/attachments/{id}",
    tag = "attachments",
    security(("bearerAuth" = [])),
    params(("id" = String, Path, description = "The attachment record's id")),
    responses(
        (status = NO_CONTENT, description = "The file is deleted"),
        (status = UNAUTHORIZED, description = "Missing, expired, or revoked token (`UNAUTHORIZED`)", body = ErrorResponse),
        (status = NOT_FOUND, description = "No file with this id (`ENTITY_NOT_FOUND`)", body = ErrorResponse),
    )
)]
pub async fn delete(
    State(state): State<AppState>,
    caller: Caller,
    PathParams(id): PathParams<String>,
) -> Result<StatusCode, HttpError> {
    state.attachments.delete(caller.user_id, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

fn too_large() -> HttpError {
    HttpError::from(
        DomainError::business_rule(
            format!("The file is larger than {} MiB.", MAX_SIZE / (1024 * 1024)),
            TOO_LARGE,
        )
        .with_context("limit", MAX_SIZE),
    )
}

/// The `Content-Type` of a download: the stored type, unless a browser could run it (markup,
/// SVG, XML, scripts), which goes out as `application/octet-stream`.
fn served_type(mime_type: &str) -> HeaderValue {
    let active = mime_type.starts_with("text/")
        && !matches!(
            mime_type,
            "text/plain" | "text/csv" | "text/markdown" | "text/calendar"
        )
        || mime_type.contains("xml")
        || mime_type.contains("html")
        || mime_type.contains("script")
        || mime_type == "image/svg+xml";
    let served = if active { UNKNOWN_MIME } else { mime_type };
    HeaderValue::from_str(served).unwrap_or(HeaderValue::from_static(UNKNOWN_MIME))
}

/// `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<percent-encoded>` (RFC 6266).
fn disposition(name: &str) -> HeaderValue {
    let fallback: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ' | '(' | ')') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded: String = name
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect();
    let value = format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}");
    HeaderValue::from_str(&value).unwrap_or(HeaderValue::from_static("attachment"))
}

#[cfg(test)]
#[path = "../../tests/routes/attachments.rs"]
mod tests;
