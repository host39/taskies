//! The rsauth adapter: the signed-in caller for handlers, and rsauth's `AuthError` answered with
//! the shared error body.
//!
//! The API mounts rsauth's router at `/api/auth` and its guard in front of `/api/v1`
//! (`apps/api/src/lib.rs`). Handlers behind the guard take a [`Caller`], so they never name
//! rsauth types; every other use of rsauth stays in the composition root.

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use rsauth::{AuthError, AuthUser};
use uuid::Uuid;

use crate::error_handler::HttpError;

/// The signed-in caller of a guarded route. Rebuilt from the database on every request, so a
/// disabled account or a revoked session loses access at once.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Caller {
    pub user_id: Uuid,
}

impl<S: Send + Sync> FromRequestParts<S> for Caller {
    type Rejection = HttpError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        // Answers `500` (and logs `rsauth.guard.missing`) on a route without the guard in front.
        let user = AuthUser::from_request_parts(parts, state)
            .await
            .map_err(|error| HttpError::Auth(Box::new(error)))?;
        Ok(Self {
            user_id: user.user_id.as_uuid(),
        })
    }
}

impl From<AuthError> for HttpError {
    fn from(error: AuthError) -> Self {
        Self::Auth(Box::new(rsauth::HttpError::from(error)))
    }
}
