//! Storage port for list members.

use async_trait::async_trait;
use uuid::Uuid;

use crate::domains::sharing::entities::{Access, Invitation, Member, Role};
use crate::domains::sharing::keys::KeyStep;
use crate::shared::errors::DomainResult;

/// An account to invite.
#[derive(Clone, Debug, PartialEq)]
pub struct NewMember {
    pub user: Uuid,
    pub role: Role,
    pub invited_as: String,
}

/// What accepting an invitation did.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Joined {
    Done,
    /// No such open invitation, or its list is gone.
    Missing,
    /// The account has a list with the same id already.
    Clash,
}

/// Every change holds the sync locks of the accounts it touches, so their devices see it as one
/// step (`RecordRepository::begin_shared`). A list exists while its owner has a live project record
/// with its id that is readable or encrypted for a group; when that goes, its members go with it.
#[async_trait]
pub trait ShareRepository: Send + Sync {
    /// The account's access to a list: its own, or one it joined. Open invitations give none.
    async fn access(&self, user: Uuid, list: &str) -> DomainResult<Option<Access>>;

    /// The accounts in a list without its owner, open invitations included, oldest first.
    async fn members(&self, owner: Uuid, list: &str) -> DomainResult<Vec<Member>>;

    /// Stores an open invitation while the account has room for it ([`OpenInvitations`]). `false`
    /// when the account is in the list already or the list is gone.
    ///
    /// [`OpenInvitations`]: crate::domains::sharing::OpenInvitations
    async fn invite(
        &self,
        owner: Uuid,
        list: &str,
        member: &NewMember,
        keys: KeyStep,
    ) -> DomainResult<bool>;

    /// `false` when the account is not in the list.
    async fn set_role(&self, owner: Uuid, list: &str, user: Uuid, role: Role)
    -> DomainResult<bool>;

    /// Removes a member or an open invitation. The list's records leave a member's devices at
    /// their next sync. `false` when the account is not in the list.
    async fn remove(
        &self,
        owner: Uuid,
        list: &str,
        user: Uuid,
        keys: KeyStep,
    ) -> DomainResult<bool>;

    /// A page of the account's open invitations, oldest first, without the first `offset`. It has
    /// at most `INVITATION_PAGE`, and no more than `PULL_BYTES` of projects unless one alone does.
    async fn invitations(&self, user: Uuid, offset: usize) -> DomainResult<Vec<Invitation>>;

    async fn invitation(&self, user: Uuid, id: Uuid) -> DomainResult<Option<Invitation>>;

    /// How many open invitations the account has.
    async fn invitation_count(&self, user: Uuid) -> DomainResult<usize>;

    /// Joins the list, whose records then reach the account's devices.
    async fn accept(&self, user: Uuid, invitation: Uuid, keys: KeyStep) -> DomainResult<Joined>;

    /// `false` when the account has no such open invitation.
    async fn decline(&self, user: Uuid, invitation: Uuid) -> DomainResult<bool>;
}
