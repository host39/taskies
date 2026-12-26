//! The rsauth adapter: the signed-in caller for handlers, and rsauth's `AuthError` answered with
//! the shared error body.
//!
//! The API mounts rsauth's router at `/api/auth` and its guard in front of `/api/v1`
//! (`apps/api/src/lib.rs`). Handlers behind the guard take a [`Caller`], so they never name
//! rsauth types; every other use of rsauth stays in the composition root.

use std::fmt;

use axum::extract::FromRequestParts;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use rsauth::{AuthError, AuthUser, RsAuth, bearer};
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

/// The caller's session token, for a route that reads its body itself and checks it again.
pub struct Session(String);

impl fmt::Debug for Session {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Session").finish_non_exhaustive()
    }
}

impl Session {
    /// Fails once the session has ended. Call it when the body has arrived, before a change.
    pub async fn check(&self, auth: &RsAuth) -> Result<(), HttpError> {
        auth.service().verify(&self.0).await?;
        Ok(())
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Session {
    type Rejection = HttpError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let header = parts.headers.get(AUTHORIZATION);
        let token = header
            .and_then(|value| value.to_str().ok())
            .and_then(bearer);
        Ok(Self(token.ok_or(AuthError::Unauthorized)?.to_owned()))
    }
}

impl From<AuthError> for HttpError {
    fn from(error: AuthError) -> Self {
        Self::Auth(Box::new(rsauth::HttpError::from(error)))
    }
}
