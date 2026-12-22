//! Who is in a list, and who may change that.

use std::sync::Arc;
use std::time::Instant;

use uuid::Uuid;

use crate::domains::sharing::entities::{
    Access, Invitation, MAX_INVITED_AS, MAX_MEMBERS, Member, Role,
};
use crate::domains::sharing::limit::InviteLimit;
use crate::domains::sharing::repository::{Joined, NewMember, ShareRepository};
use crate::domains::sync::Vaults;
use crate::shared::errors::{DomainError, DomainResult};

pub struct SharingService {
    shares: Arc<dyn ShareRepository>,
    vaults: Arc<dyn Vaults>,
    lookups: InviteLimit,
}

impl SharingService {
    pub fn new(shares: Arc<dyn ShareRepository>, vaults: Arc<dyn Vaults>) -> Self {
        Self {
            shares,
            vaults,
            lookups: InviteLimit::default(),
        }
    }

    /// Everyone in a list, its owner first. Only the owner sees open invitations.
    pub async fn members(&self, caller: Uuid, list: &str) -> DomainResult<Vec<Member>> {
        let access = self.access(caller, list).await?;
        let mut members = vec![Member {
            user: access.owner,
            role: Role::Owner,
            invited_as: None,
        }];
        members.extend(
            self.shares
                .members(access.owner, list)
                .await?
                .into_iter()
                .filter(|member| access.role == Role::Owner || member.invited_as.is_none()),
        );
        Ok(members)
    }

    /// Checks that the caller may invite people to a list. Call it before looking an account up,
    /// so only the owner of a list learns whether an account exists, and only a few times.
    pub async fn check_invite(&self, caller: Uuid, list: &str) -> DomainResult<()> {
        self.may_invite(caller, list).await?;
        self.lookups.count(caller, Instant::now())
    }

    async fn may_invite(&self, caller: Uuid, list: &str) -> DomainResult<()> {
        let access = self.owned(caller, list).await?;
        if access.inbox {
            return Err(refused("The Inbox cannot be shared.", "INBOX_NOT_SHARED"));
        }
        self.require_plaintext(caller).await
    }

    pub async fn invite(&self, caller: Uuid, list: &str, member: NewMember) -> DomainResult<()> {
        self.may_invite(caller, list).await?;
        grantable(member.role)?;
        let length = member.invited_as.chars().count();
        if length == 0 || length > MAX_INVITED_AS {
            return Err(
                DomainError::validation("Enter a username or an email address.")
                    .with_field("account"),
            );
        }
        if member.user == caller {
            return Err(DomainError::validation("You own this list already.").with_field("account"));
        }
        if self.shares.members(caller, list).await?.len() >= MAX_MEMBERS {
            return Err(refused(
                "A list can be shared with at most 50 people.",
                "TOO_MANY_MEMBERS",
            )
            .with_context("limit", MAX_MEMBERS));
        }
        if !self.shares.invite(caller, list, &member).await? {
            return Err(refused(
                "This person is in the list or invited already.",
                "ALREADY_MEMBER",
            ));
        }
        Ok(())
    }

    pub async fn set_role(
        &self,
        caller: Uuid,
        list: &str,
        user: Uuid,
        role: Role,
    ) -> DomainResult<()> {
        self.owned(caller, list).await?;
        grantable(role)?;
        found(self.shares.set_role(caller, list, user, role).await?, user)
    }

    /// The owner removes anyone else; a member removes only themselves.
    pub async fn remove(&self, caller: Uuid, list: &str, user: Uuid) -> DomainResult<()> {
        let access = self.access(caller, list).await?;
        if user == access.owner {
            return Err(refused(
                "The owner cannot leave a list. Delete it, or remove the other people.",
                "OWNER_STAYS",
            ));
        }
        if caller != access.owner && caller != user {
            return Err(owner_only());
        }
        found(self.shares.remove(access.owner, list, user).await?, user)
    }

    pub async fn invitations(&self, caller: Uuid) -> DomainResult<Vec<Invitation>> {
        self.shares.invitations(caller).await
    }

    pub async fn accept(&self, caller: Uuid, invitation: Uuid) -> DomainResult<()> {
        self.require_plaintext(caller).await?;
        match self.shares.accept(caller, invitation).await? {
            Joined::Done => Ok(()),
            Joined::Missing => Err(no_invitation(invitation)),
            Joined::Clash => Err(refused(
                "This account has a list with the same id already.",
                "LIST_EXISTS",
            )),
        }
    }

    pub async fn decline(&self, caller: Uuid, invitation: Uuid) -> DomainResult<()> {
        if self.shares.decline(caller, invitation).await? {
            Ok(())
        } else {
            Err(no_invitation(invitation))
        }
    }

    async fn access(&self, caller: Uuid, list: &str) -> DomainResult<Access> {
        self.shares
            .access(caller, list)
            .await?
            .ok_or_else(|| DomainError::not_found("List", list))
    }

    async fn owned(&self, caller: Uuid, list: &str) -> DomainResult<Access> {
        let access = self.access(caller, list).await?;
        if access.role == Role::Owner {
            Ok(access)
        } else {
            Err(owner_only())
        }
    }

    /// The server cannot tell which list an encrypted record belongs to, and an encrypted
    /// account must not send plaintext, so encryption and sharing exclude each other.
    async fn require_plaintext(&self, user: Uuid) -> DomainResult<()> {
        if self.vaults.status(user).await?.is_some() {
            return Err(refused(
                "End-to-end encryption is on for this account, so it cannot use shared lists.",
                "ENCRYPTION_ON",
            ));
        }
        Ok(())
    }
}

fn grantable(role: Role) -> DomainResult<()> {
    if role == Role::Owner {
        return Err(DomainError::validation("Choose editor or viewer.").with_field("role"));
    }
    Ok(())
}

fn found(changed: bool, user: Uuid) -> DomainResult<()> {
    if changed {
        Ok(())
    } else {
        Err(DomainError::not_found("Member", user.to_string()))
    }
}

fn owner_only() -> DomainError {
    DomainError::forbidden("Only the owner of the list can do this.")
}

fn refused(message: &str, code: &str) -> DomainError {
    DomainError::business_rule(message, code)
}

fn no_invitation(id: Uuid) -> DomainError {
    DomainError::not_found("Invitation", id.to_string())
}
