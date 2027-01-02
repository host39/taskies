//! Maps errors to HTTP responses.
//!
//! Services fail with `DomainError`; handlers return `Result<_, HttpError>` and `?` converts.
//! Every failure body is a `taskies_contracts::ErrorResponse`.
//!
//! | Error | Status |
//! | --- | --- |
//! | `Validation` | 400 |
//! | `Domain` | 400 |
//! | `Forbidden` | 403 |
//! | `EntityNotFound` | 404 |
//! | `BusinessRule` | 422; `ATTACHMENT_TOO_LARGE` 413, `QUOTA_EXCEEDED` 507, `BACKUP_RATE_LIMITED`, `INVITE_RATE_LIMITED` and `TOO_MANY_INVITATIONS` 429, `BACKUPS_OFF` 503 |
//! | `Internal` | 500 (generic message; details only in logs) |
//!
//! rsauth's `AuthError` answers as rsauth's own routes do (status, body, `Retry-After`,
//! `WWW-Authenticate: Bearer`); the body is the same envelope.

use std::error::Error as _;

use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use taskies_contracts::ErrorResponse;
use taskies_core::{
    BACKUPS_OFF, DomainError, INVITE_LIMITED, QUOTA_EXCEEDED, RATE_LIMITED, TOO_LARGE,
    TOO_MANY_INVITATIONS,
};

use crate::request_id;

#[derive(Debug)]
pub enum HttpError {
    /// A domain or infrastructure failure from a service.
    Domain(DomainError),
    /// An rsauth failure, answered exactly like the auth routes answer it.
    Auth(Box<rsauth::HttpError>),
    /// A transport-level rejection (for example an oversized body) with a ready-made body.
    Status {
        status: StatusCode,
        /// Boxed to keep every handler's `Result` small.
        body: Box<ErrorResponse>,
    },
}

impl HttpError {
    pub fn status(status: StatusCode, message: &str, code: &str) -> Self {
        Self::Status {
            status,
            body: Box::new(ErrorResponse::new(message, code)),
        }
    }
}

impl From<DomainError> for HttpError {
    fn from(error: DomainError) -> Self {
        Self::Domain(error)
    }
}

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        if let Self::Auth(error) = self {
            // rsauth logs its own failures (`rsauth.http.*`).
            return error.with_request_id(request_id::current()).into_response();
        }
        let (status, mut body) = match &self {
            Self::Domain(error) => (status_code(error), format_error(error)),
            Self::Status { status, body } => (*status, body.as_ref().clone()),
            // Answered above.
            Self::Auth(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
        body.request_id = request_id::current();
        log(&self, status, &body);
        let database_busy = body.code.as_deref() == Some("DATABASE_BUSY");
        let mut response = (status, Json(body)).into_response();
        if database_busy {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("2"));
        }
        response
    }
}

/// Fallback for unknown routes.
pub async fn not_found() -> Response {
    HttpError::status(StatusCode::NOT_FOUND, "Not found", "NOT_FOUND").into_response()
}

/// Fallback for a known route called with a method it does not have.
pub async fn method_not_allowed() -> Response {
    HttpError::status(
        StatusCode::METHOD_NOT_ALLOWED,
        "Method not allowed",
        "METHOD_NOT_ALLOWED",
    )
    .into_response()
}

fn status_code(error: &DomainError) -> StatusCode {
    match error {
        DomainError::Forbidden { .. } => StatusCode::FORBIDDEN,
        DomainError::EntityNotFound { .. } => StatusCode::NOT_FOUND,
        DomainError::Validation { .. } | DomainError::Domain { .. } => StatusCode::BAD_REQUEST,
        DomainError::BusinessRule { rule_code, .. } => match rule_code.as_str() {
            TOO_LARGE => StatusCode::PAYLOAD_TOO_LARGE,
            QUOTA_EXCEEDED => StatusCode::INSUFFICIENT_STORAGE,
            RATE_LIMITED | INVITE_LIMITED | TOO_MANY_INVITATIONS | "ACCOUNT_BUSY" => {
                StatusCode::TOO_MANY_REQUESTS
            }
            BACKUPS_OFF | "DATABASE_BUSY" => StatusCode::SERVICE_UNAVAILABLE,
            "SHARING_CONFLICT" | "LIST_MEMBERS_CHANGED" => StatusCode::CONFLICT,
            _ => StatusCode::UNPROCESSABLE_ENTITY,
        },
        DomainError::Internal { .. } => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// Every body carries the message and `code`, `details` when there is context, and `field` for
/// validation. Internal errors carry only a generic message.
fn format_error(error: &DomainError) -> ErrorResponse {
    if let DomainError::Internal { .. } = error {
        return ErrorResponse::new("An unexpected error occurred", "INTERNAL_ERROR");
    }
    let field = match error {
        DomainError::Validation { field, .. } => field.clone(),
        _ => None,
    };
    ErrorResponse {
        error: error.to_string(),
        code: Some(error.code().to_owned()),
        field,
        details: Some(error.context()).filter(|context| !context.is_empty()),
        ..ErrorResponse::default()
    }
}

fn log(error: &HttpError, status: StatusCode, body: &ErrorResponse) {
    let status_code = status.as_u16();
    let code = body.code.as_deref();
    let request_id = body.request_id.as_deref();

    if status.is_server_error() {
        let (reason, source) = match error {
            HttpError::Domain(error) => {
                (error.to_string(), error.source().map(ToString::to_string))
            }
            HttpError::Status { body, .. } => (body.error.clone(), None),
            HttpError::Auth(_) => return,
        };
        tracing::error!(
            status = status_code,
            code,
            reason,
            source,
            request_id,
            "middleware.error.internal"
        );
    } else {
        tracing::warn!(
            status = status_code,
            code,
            reason = body.error,
            request_id,
            "middleware.error.client"
        );
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn json_body(error: &DomainError) -> Value {
        serde_json::to_value(format_error(error)).expect("serializes")
    }

    #[test]
    fn maps_validation_to_400() {
        let error = DomainError::validation("Invalid email").with_field("email");
        assert_eq!(status_code(&error), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(&error),
            json!({ "error": "Invalid email", "code": "VALIDATION_ERROR", "field": "email" })
        );
    }

    #[test]
    fn maps_forbidden_to_403() {
        let error = DomainError::forbidden("Not allowed");
        assert_eq!(status_code(&error), StatusCode::FORBIDDEN);
        assert_eq!(
            json_body(&error),
            json!({ "error": "Not allowed", "code": "FORBIDDEN" })
        );
    }

    #[test]
    fn passes_context_to_details_for_every_client_error() {
        for error in [
            DomainError::validation("Too long").with_context("max", 80),
            DomainError::forbidden("Not allowed").with_context("max", 80),
            DomainError::new("Domain failure", "CUSTOM").with_context("max", 80),
            DomainError::business_rule("Rule violated", "RULE").with_context("max", 80),
        ] {
            assert_eq!(
                json_body(&error)["details"],
                json!({ "max": 80 }),
                "{error}"
            );
        }
    }

    #[test]
    fn maps_not_found_to_404() {
        let error = DomainError::not_found("Widget", "abc");
        assert_eq!(status_code(&error), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(&error),
            json!({
                "error": "Widget with id 'abc' not found",
                "code": "ENTITY_NOT_FOUND",
                "details": { "entityName": "Widget", "entityId": "abc" }
            })
        );
    }

    #[test]
    fn maps_business_rule_to_422() {
        let error = DomainError::business_rule("Rule violated", "RULE_VIOLATED");
        assert_eq!(status_code(&error), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            json_body(&error),
            json!({ "error": "Rule violated", "code": "RULE_VIOLATED" })
        );
    }

    #[test]
    fn maps_attachment_limits_to_413_and_507() {
        let large = DomainError::business_rule("Too large", TOO_LARGE);
        assert_eq!(status_code(&large), StatusCode::PAYLOAD_TOO_LARGE);
        let full = DomainError::business_rule("Full", QUOTA_EXCEEDED);
        assert_eq!(status_code(&full), StatusCode::INSUFFICIENT_STORAGE);
    }

    #[test]
    fn maps_domain_to_400() {
        let error = DomainError::new("Domain failure", "CUSTOM");
        assert_eq!(status_code(&error), StatusCode::BAD_REQUEST);
        assert_eq!(json_body(&error)["code"], "CUSTOM");
    }

    #[test]
    fn hides_internal_errors() {
        let error = DomainError::internal("database.widgets.insert.failed", "boom");
        assert_eq!(status_code(&error), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            json_body(&error),
            json!({ "error": "An unexpected error occurred", "code": "INTERNAL_ERROR" })
        );
    }
}
