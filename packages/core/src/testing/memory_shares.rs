//! [`ShareRepository`] of [`MemoryRecords`].

use async_trait::async_trait;
use uuid::Uuid;

use crate::domains::sharing::{
    Access, INVITATION_PAGE, InventoryLimits, InventoryRecord, Invitation, Joined, KeyStep,
    ListInventory, Member, NewMember, OpenInvitations, Role, ShareRepository, group_of,
    member_view,
};
use crate::domains::sync::{Kind, Record};
use crate::shared::errors::{DomainError, DomainResult};
use crate::testing::memory_records::{MemberRow, MemoryRecords, State, listed};

impl State {
    /// The live project record of a list.
    fn project(&self, owner: Uuid, list: &str) -> Option<&Record> {
        self.rows
            .get(&(owner, Kind::Projects, list.to_owned()))
            .filter(|record| listed(record).is_some())
    }

    fn member(&mut self, owner: Uuid, list: &str, user: Uuid) -> Option<&mut MemberRow> {
        self.members
            .iter_mut()
            .find(|member| member.owner == owner && member.list == list && member.user == user)
    }

    fn open(&self, user: Uuid) -> impl Iterator<Item = &MemberRow> {
        self.members
            .iter()
            .filter(move |member| !member.joined && member.user == user)
    }

    fn invitation(&self, member: &MemberRow) -> Option<Invitation> {
        let project = self.project(member.owner, &member.list)?;
        Some(Invitation {
            id: member.id,
            owner: member.owner,
            list: member.list.clone(),
            project: member_view(Kind::Projects, project.data.as_ref()?)?,
            role: member.role,
        })
    }
}

#[async_trait]
impl ShareRepository for MemoryRecords {
    async fn inventory(
        &self,
        user: Uuid,
        group: Uuid,
        limits: InventoryLimits,
    ) -> DomainResult<Option<ListInventory>> {
        let state = self.lock();
        let group = group.to_string();
        let project = state.rows.iter().find(|((owner, kind, list), record)| {
            *kind == Kind::Projects
                && record.data.as_ref().and_then(group_of) == Some(group.as_str())
                && (*owner == user
                    || state.members.iter().any(|member| {
                        member.owner == *owner
                            && member.list == *list
                            && member.user == user
                            && member.joined
                    }))
        });
        let Some(((owner, _, list), _)) = project else {
            return Ok(None);
        };
        let mut records: Vec<_> = state
            .keys_in(*owner, list)
            .into_iter()
            .filter_map(|(kind, id)| {
                let record = state.rows.get(&(*owner, kind, id.clone()))?;
                Some(InventoryRecord {
                    kind,
                    id,
                    seq: record.seq,
                    updated_at: record.updated_at,
                    data: record.data.clone()?,
                })
            })
            .collect();
        let bytes = records
            .iter()
            .map(|record| record.data.to_string().len() + record.id.len() + 130)
            .sum::<usize>();
        if i64::try_from(records.len()).unwrap_or(i64::MAX) > limits.records
            || i64::try_from(bytes).unwrap_or(i64::MAX) > limits.bytes
        {
            return Err(InventoryLimits::exceeded());
        }
        records.sort_by_key(|record| record.seq);
        Ok(Some(ListInventory {
            list: list.clone(),
            history: Uuid::nil(),
            boundary: state.seq,
            records,
        }))
    }

    async fn clean_keys(
        &self,
        owner: Uuid,
        absent: &[(String, Uuid)],
        _keys: KeyStep,
    ) -> DomainResult<()> {
        let state = self.lock();
        for (group, user) in absent {
            let list = state.rows.iter().find(|((account, kind, _), record)| {
                *account == owner
                    && *kind == Kind::Projects
                    && record.data.as_ref().and_then(group_of) == Some(group.as_str())
            });
            if list.is_none_or(|((_, _, list), _)| {
                state.members.iter().any(|member| {
                    member.owner == owner && member.list == *list && member.user == *user
                })
            }) {
                return Err(DomainError::business_rule(
                    "The list's memberships changed. Read the list again.",
                    "LIST_MEMBERS_CHANGED",
                ));
            }
        }
        Ok(())
    }

    async fn access(&self, user: Uuid, list: &str) -> DomainResult<Option<Access>> {
        let state = self.lock();
        if let Some(record) = state.project(user, list) {
            let inbox = record
                .data
                .as_ref()
                .is_some_and(|data| data["inbox"] == true);
            return Ok(Some(Access {
                owner: user,
                role: Role::Owner,
                inbox,
                group: state.group(user, list),
            }));
        }
        Ok(state
            .members
            .iter()
            .find(|member| member.joined && member.user == user && member.list == list)
            .map(|member| Access {
                owner: member.owner,
                role: member.role,
                inbox: false,
                group: state.group(member.owner, &member.list),
            }))
    }

    async fn members(&self, owner: Uuid, list: &str) -> DomainResult<Vec<Member>> {
        Ok(self
            .lock()
            .members
            .iter()
            .filter(|member| member.owner == owner && member.list == list)
            .map(|member| Member {
                user: member.user,
                role: member.role,
                invited_as: (!member.joined).then(|| member.invited_as.clone()),
            })
            .collect())
    }

    async fn invite(
        &self,
        owner: Uuid,
        list: &str,
        member: &NewMember,
        _keys: KeyStep,
    ) -> DomainResult<bool> {
        let mut state = self.lock();
        OpenInvitations {
            sender: state
                .open(member.user)
                .filter(|open| open.owner == owner)
                .count(),
            total: state.open(member.user).count(),
        }
        .check()?;
        if state.project(owner, list).is_none() || state.member(owner, list, member.user).is_some()
        {
            return Ok(false);
        }
        state.members.push(MemberRow {
            id: Uuid::new_v4(),
            owner,
            list: list.to_owned(),
            user: member.user,
            role: member.role,
            invited_as: member.invited_as.clone(),
            joined: false,
        });
        Ok(true)
    }

    async fn set_role(
        &self,
        owner: Uuid,
        list: &str,
        user: Uuid,
        role: Role,
    ) -> DomainResult<bool> {
        let mut state = self.lock();
        let member = state.member(owner, list, user);
        Ok(member.map(|member| member.role = role).is_some())
    }

    async fn remove(
        &self,
        owner: Uuid,
        list: &str,
        user: Uuid,
        _keys: KeyStep,
    ) -> DomainResult<bool> {
        let left = self
            .lock()
            .leave(|member| member.owner == owner && member.list == list && member.user == user);
        Ok(left > 0)
    }

    async fn invitations(&self, user: Uuid, offset: usize) -> DomainResult<Vec<Invitation>> {
        let state = self.lock();
        let page = state.open(user).skip(offset).take(INVITATION_PAGE);
        Ok(page.filter_map(|member| state.invitation(member)).collect())
    }

    async fn invitation(&self, user: Uuid, id: Uuid) -> DomainResult<Option<Invitation>> {
        let state = self.lock();
        let member = state.open(user).find(|member| member.id == id);
        Ok(member.and_then(|member| state.invitation(member)))
    }

    async fn invitation_count(&self, user: Uuid) -> DomainResult<usize> {
        Ok(self.lock().open(user).count())
    }

    async fn accept(&self, user: Uuid, invitation: Uuid, _keys: KeyStep) -> DomainResult<Joined> {
        let mut state = self.lock();
        let Some((owner, list)) = state
            .members
            .iter()
            .find(|member| member.id == invitation && member.user == user && !member.joined)
            .map(|member| (member.owner, member.list.clone()))
        else {
            return Ok(Joined::Missing);
        };
        let clash = state.project(user, &list).is_some()
            || state
                .members
                .iter()
                .any(|member| member.joined && member.user == user && member.list == list);
        if clash {
            return Ok(Joined::Clash);
        }
        if let Some(member) = state.member(owner, &list, user) {
            member.joined = true;
            member.invited_as.clear();
        }
        for (kind, id) in state.keys_in(owner, &list) {
            let seq = state.next_seq();
            if let Some(record) = state.rows.get_mut(&(owner, kind, id)) {
                record.seq = seq;
            }
        }
        Ok(Joined::Done)
    }

    async fn decline(&self, user: Uuid, invitation: Uuid) -> DomainResult<bool> {
        let left = self
            .lock()
            .leave(|member| member.id == invitation && member.user == user && !member.joined);
        Ok(left > 0)
    }
}
