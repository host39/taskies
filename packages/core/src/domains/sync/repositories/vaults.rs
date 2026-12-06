//! Port to the account's key vault (rsauth, `docs/e2ee.md`). Sync only needs to know whether an
//! account has one and its key id: the vault holds wrapped keys the server cannot read.

use async_trait::async_trait;
use uuid::Uuid;

use crate::shared::errors::DomainResult;

#[async_trait]
pub trait Vaults: Send + Sync {
    /// The key id of the user's vault (base64url), `None` when the user has none.
    async fn kid(&self, user: Uuid) -> DomainResult<Option<String>>;
}
