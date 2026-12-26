//! Account admission between header authentication and reading a protected body.
//! A permit follows a response stream until it finishes or the client disconnects.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use taskies_middleware::{Caller, HttpError};
use uuid::Uuid;

#[derive(Clone, Default)]
pub(super) struct Limits(Arc<Mutex<HashMap<Uuid, Usage>>>);

#[derive(Default)]
struct Usage {
    active: usize,
    answering: bool,
    uploading: bool,
}

struct Permit {
    limits: Limits,
    user: Uuid,
    answer: bool,
    upload: bool,
}

impl Limits {
    fn enter(&self, user: Uuid, answer: bool, upload: bool) -> Option<Permit> {
        let mut accounts = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let usage = accounts.entry(user).or_default();
        if usage.active >= 3 || (answer && usage.answering) || (upload && usage.uploading) {
            return None;
        }
        usage.active += 1;
        usage.answering |= answer;
        usage.uploading |= upload;
        Some(Permit {
            limits: self.clone(),
            user,
            answer,
            upload,
        })
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut accounts = self
            .limits
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(usage) = accounts.get_mut(&self.user) {
            usage.active -= 1;
            usage.answering &= !self.answer;
            usage.uploading &= !self.upload;
            if usage.active == 0 {
                accounts.remove(&self.user);
            }
        }
    }
}

pub(super) async fn admit(
    State(limits): State<Limits>,
    caller: Caller,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let answer = request.method() == Method::POST && path.ends_with("/v1/assistant");
    let upload = request.method() == Method::PUT && path.starts_with("/v1/attachments/");
    let Some(permit) = limits.enter(caller.user_id, answer, upload) else {
        return HttpError::status(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests for this account. Try again shortly.",
            "RATE_LIMITED",
        )
        .into_response();
    };
    let response = next.run(request).await;
    // The upload is finished and errors never carry the requested stream. Release
    // those permits immediately, including for a retry after an interrupted body.
    if upload || !response.status().is_success() {
        return response;
    }
    response.map(|body| {
        Body::from_stream(body.into_data_stream().inspect(move |_| {
            let _ = &permit;
        }))
    })
}

#[cfg(test)]
#[path = "../../tests/routes/fairness.rs"]
mod tests;
