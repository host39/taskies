//! Who is in a list, and who may change that.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;
use std::time::Instant;

use taskies_crypto::MAX_GROUP_MEMBERS;
use taskies_domain::sync::INBOX_ID;
use uuid::Uuid;

use crate::domains::sharing::entities::{
    Access, Invitation, ListInventory, MAX_INVITED_AS, MAX_MEMBERS, Member, Role,
};
use crate::domains::sharing::keys::KeyStep;
use crate::domains::sharing::limit::{LOOKUP_SPAN, LOOKUPS, lookup_refused};
use crate::domains::sharing::private::{group_of, sealed_member_view};
use crate::domains::sharing::repository::{InventoryLimits, Joined, NewMember, ShareRepository};
use crate::domains::sync::Vaults;
use crate::shared::errors::{DomainError, DomainResult};
use crate::shared::usage::UsageLimit;

pub struct SharingService {
    shares: Arc<dyn ShareRepository>,
    vaults: Arc<dyn Vaults>,
    lookups: UsageLimit,
}

impl fmt::Debug for SharingService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SharingService")
            .finish_non_exhaustive()
    }
}

impl SharingService {
    pub fn new(shares: Arc<dyn ShareRepository>, vaults: Arc<dyn Vaults>) -> Self {
        Self {
            shares,
            vaults,
            lookups: UsageLimit::new(LOOKUPS, LOOKUP_SPAN),
        }
    }

    pub async fn inventory(&self, caller: Uuid, group: Uuid) -> DomainResult<ListInventory> {
        let limits = InventoryLimits {
            records: 1_000,
            bytes: 1024 * 1024,
        };
        let mut inventory = self
            .shares
            .inventory(caller, group, limits)
            .await?
            .ok_or_else(|| DomainError::not_found("List group", group.to_string()))?;
        let group = group.to_string();
        for record in &mut inventory.records {
            record.data = sealed_member_view(record.kind, &record.data, &group, &inventory.list)
                .ok_or_else(|| {
                    refused(
                        "This list contains a record that cannot be verified.",
                        "LIST_INVENTORY_INVALID",
                    )
                })?;
        }
        Ok(inventory)
    }

    pub async fn clean_keys(
        &self,
        caller: Uuid,
        groups: &[String],
        absent: &HashMap<String, Vec<Uuid>>,
        keys: KeyStep,
    ) -> DomainResult<()> {
        let invalid = || DomainError::validation("The list key cleanup is invalid.");
        if groups.is_empty() {
            return Err(invalid());
        }
        let mut holders = Vec::new();
        for group in groups {
            let people = absent.get(group).ok_or_else(invalid)?;
            // Former key holders can outnumber the list's current members.
            if people.is_empty() || people.len() > MAX_GROUP_MEMBERS {
                return Err(invalid());
            }
            holders.extend(people.iter().map(|person| (group.clone(), *person)));
        }
        self.shares.clean_keys(caller, &holders, keys).await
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
        self.lookups
            .count(caller, Instant::now())
            .map_err(lookup_refused)
    }

    pub async fn may_invite(&self, caller: Uuid, list: &str) -> DomainResult<Access> {
        if list == INBOX_ID {
            return Err(refused("The Inbox cannot be shared.", "INBOX_NOT_SHARED"));
        }
        let access = self.owned(caller, list).await?;
        if access.inbox {
            return Err(refused("The Inbox cannot be shared.", "INBOX_NOT_SHARED"));
        }
        if access.group.is_none() && self.encrypted(caller).await? {
            return Err(refused(
                "This list is not encrypted for sharing yet.",
                "LIST_NOT_ENCRYPTED",
            ));
        }
        Ok(access)
    }

    async fn encrypted(&self, user: Uuid) -> DomainResult<bool> {
        Ok(self.vaults.status(user).await?.is_some())
    }

    pub async fn invite(
        &self,
        caller: Uuid,
        list: &str,
        member: NewMember,
        keys: KeyStep,
    ) -> DomainResult<()> {
        let access = self.may_invite(caller, list).await?;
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
        // Everybody in a list is encrypted, or nobody is: the server must not get in plaintext
        // what one of them keeps from it.
        match (access.group.is_some(), self.encrypted(member.user).await?) {
            (true, false) => {
                return Err(refused(
                    "This list is end-to-end encrypted, and this person has not turned encryption on.",
                    "MEMBER_NOT_ENCRYPTED",
                ));
            }
            (false, true) => {
                return Err(refused(
                    "This person uses end-to-end encryption. Turn it on for your account to share lists with them.",
                    "MEMBER_ENCRYPTED",
                ));
            }
            _ => {}
        }
        if self.shares.members(caller, list).await?.len() >= MAX_MEMBERS {
            return Err(refused(
                "A list can be shared with at most 50 people.",
                "TOO_MANY_MEMBERS",
            )
            .with_context("limit", MAX_MEMBERS));
        }
        if !self.shares.invite(caller, list, &member, keys).await? {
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
    pub async fn remove(
        &self,
        caller: Uuid,
        list: &str,
        user: Uuid,
        keys: KeyStep,
    ) -> DomainResult<()> {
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
        found(
            self.shares.remove(access.owner, list, user, keys).await?,
            user,
        )
    }

    /// A page of the caller's open invitations, oldest first, without the first `offset`. The name
    /// of an encrypted list is readable once the owner's device gave the caller its key.
    pub async fn invitations(&self, caller: Uuid, offset: usize) -> DomainResult<Vec<Invitation>> {
        self.shares.invitations(caller, offset).await
    }

    pub async fn invitation_count(&self, caller: Uuid) -> DomainResult<usize> {
        self.shares.invitation_count(caller).await
    }

    pub async fn invitation(&self, caller: Uuid, id: Uuid) -> DomainResult<Invitation> {
        self.shares
            .invitation(caller, id)
            .await?
            .ok_or_else(|| no_invitation(id))
    }

    /// Joins the list. An encrypted one takes the caller's acceptance of its group first.
    pub async fn accept(&self, caller: Uuid, invitation: Uuid, keys: KeyStep) -> DomainResult<()> {
        let open = self.invitation(caller, invitation).await?;
        match group_of(&open.project) {
            Some(_) if keys.is_empty() => {
                return Err(refused(
                    "Accept the key of this list first.",
                    "KEY_NOT_ACCEPTED",
                ));
            }
            None if self.encrypted(caller).await? => {
                return Err(refused(
                    "End-to-end encryption is on for this account, so it can only join encrypted lists.",
                    "ENCRYPTION_ON",
                ));
            }
            _ => {}
        }
        match self.shares.accept(caller, invitation, keys).await? {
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
