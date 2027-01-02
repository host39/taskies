//! Sharing: lists one account shares with others on the same server (`docs/sync.md`, "Shared
//! Lists"). The records of a shared list stay in the owner's account; this domain decides who
//! belongs to a list, with which role, and what of the owner's records members may see.

mod entities;
mod keys;
mod limit;
mod private;
mod repository;
mod service;

pub use crate::domains::sharing::entities::{
    Access, InventoryRecord, Invitation, ListInventory, MAX_INVITED_AS, MAX_MEMBERS, Member, Role,
    Share,
};
pub use crate::domains::sharing::keys::KeyStep;
pub use crate::domains::sharing::limit::{
    INVITATION_PAGE, INVITE_LIMITED, MAX_INVITATIONS, MAX_SENDER_INVITATIONS, OpenInvitations,
    TOO_MANY_INVITATIONS,
};
pub use crate::domains::sharing::private::{
    group_of, list_of, member_change, member_view, sealed_member_view,
};
pub use crate::domains::sharing::repository::{
    InventoryLimits, Joined, NewMember, ShareRepository,
};
pub use crate::domains::sharing::service::SharingService;
pub use taskies_crypto::list_group;
