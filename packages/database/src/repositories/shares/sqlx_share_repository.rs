//! `sqlx` implementation of the core [`ShareRepository`]. Changes take the sync locks of the
//! accounts they touch, so a device sees a list and its records change in one step.

mod inventory;

use async_trait::async_trait;
use serde_json::Value;
use sqlx::{Postgres, Transaction};
use taskies_core::domains::sharing::{InventoryLimits, KeyStep, ListInventory};
use taskies_core::{
    Access, DomainError, DomainResult, INVITATION_PAGE, Invitation, Joined, Kind, Member,
    NewMember, OpenInvitations, PULL_BYTES, Role, ShareRepository, member_view,
};
use uuid::Uuid;

use crate::repositories::groups::GroupStep;
use crate::repositories::query_error;
use crate::repositories::records::{lock_error, lock_users, role_of};
use crate::types::DbPool;

#[derive(Clone, Debug)]
pub struct SqlxShareRepository {
    pool: DbPool,
}

impl SqlxShareRepository {
    pub fn new(pool: DbPool) -> Self {
        Self { pool }
    }

    pub async fn begin_invitations(
        &self,
        user: Uuid,
    ) -> DomainResult<Transaction<'static, Postgres>> {
        let failed = transaction_errors("database.shares.invitations.lock.failed", true);
        let mut transaction = self.pool.begin().await.map_err(failed)?;
        // Keep new invitations out of both stores while a bulk decline runs.
        sqlx::query("SELECT pg_advisory_xact_lock($1::int, hashtext($2::uuid::text))")
            .bind(0x696e_7674_i32)
            .bind(user)
            .execute(&mut *transaction)
            .await
            .map_err(failed)?;
        Ok(transaction)
    }

    pub async fn decline_all_in(
        transaction: &mut Transaction<'_, Postgres>,
        user: Uuid,
    ) -> DomainResult<()> {
        sqlx::query("DELETE FROM list_members WHERE user_id = $1 AND accepted_at IS NULL")
            .bind(user)
            .execute(&mut **transaction)
            .await
            .map_err(transaction_errors("database.shares.decline.failed", true))?;
        Ok(())
    }

    async fn start(
        &self,
        users: &[Uuid],
        keys: KeyStep,
        failed: impl Fn(sqlx::Error) -> DomainError + Copy + Send,
    ) -> DomainResult<Transaction<'static, Postgres>> {
        let mut transaction = self.pool.begin().await.map_err(failed)?;
        Self::start_changes(&mut transaction, users, keys, failed).await?;
        Ok(transaction)
    }

    async fn start_changes(
        transaction: &mut Transaction<'_, Postgres>,
        users: &[Uuid],
        keys: KeyStep,
        failed: impl Fn(sqlx::Error) -> DomainError + Copy + Send,
    ) -> DomainResult<()> {
        let step = keys.take::<Box<dyn GroupStep>>()?;
        if let Some(step) = step {
            step.run(transaction).await?;
        }
        lock_users(transaction, users).await.map_err(failed)?;
        Ok(())
    }

    /// The open invitations of an account, oldest first, or only the one with `id`. It reads the
    /// projects of a single page and leaves out what would pass the byte limit.
    async fn open(
        &self,
        user: Uuid,
        id: Option<Uuid>,
        offset: usize,
    ) -> DomainResult<Vec<Invitation>> {
        let rows: Vec<(Uuid, Uuid, String, Value, String)> = sqlx::query_as(
            "WITH page AS (
               SELECT id, owner_id, list_id, role, created_at FROM list_members
               WHERE user_id = $1 AND accepted_at IS NULL AND ($2::uuid IS NULL OR id = $2)
               ORDER BY created_at, id OFFSET $3 LIMIT $4
             ), sized AS (
               SELECT page.*, list.data, row_number() OVER oldest AS position,
                 sum(octet_length(list.data::text)) OVER oldest AS bytes
               FROM page
               JOIN records list ON list.user_id = page.owner_id AND list.kind = 'projects'
                AND list.id = page.list_id AND list.list_id IS NOT NULL
               WINDOW oldest AS (ORDER BY page.created_at, page.id)
             )
             SELECT id, owner_id, list_id, data, role FROM sized
             WHERE position = 1 OR bytes <= $5 ORDER BY created_at, id",
        )
        .bind(user)
        .bind(id)
        .bind(i64::try_from(offset).unwrap_or(i64::MAX))
        .bind(INVITATION_PAGE as i64)
        .bind(PULL_BYTES as i64)
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.shares.invitations.failed"))?;
        rows.into_iter()
            .map(|(id, owner, list, project, role)| {
                let project = member_view(Kind::Projects, &project).ok_or_else(|| {
                    DomainError::internal("database.shares.invitations.unreadable", id.to_string())
                })?;
                Ok(Invitation {
                    id,
                    owner,
                    list,
                    project,
                    role: role_of(&role)?,
                })
            })
            .collect()
    }

    async fn join(&self, user: Uuid, invitation: Uuid, keys: KeyStep) -> DomainResult<Joined> {
        let failed = transaction_errors("database.shares.accept.failed", !keys.is_empty());
        let owner: Option<Uuid> = sqlx::query_scalar(
            "SELECT owner_id FROM list_members
             WHERE id = $1 AND user_id = $2 AND accepted_at IS NULL AND list_id <> 'inbox'",
        )
        .bind(invitation)
        .bind(user)
        .fetch_optional(&self.pool)
        .await
        .map_err(failed)?;
        let Some(owner) = owner else {
            return Ok(Joined::Missing);
        };
        let mut transaction = self.start(&[owner, user], keys, failed).await?;
        let joined: Result<Option<String>, sqlx::Error> = sqlx::query_scalar(
            "UPDATE list_members SET accepted_at = now(), invited_as = ''
             WHERE id = $1 AND user_id = $2 AND accepted_at IS NULL
               AND list_id <> 'inbox'
               AND EXISTS (SELECT 1 FROM records list
                           WHERE list.user_id = list_members.owner_id AND list.kind = 'projects'
                             AND list.id = list_members.list_id AND list.list_id IS NOT NULL
                             AND list.data -> 'inbox' IS DISTINCT FROM 'true'::jsonb)
               AND NOT EXISTS (SELECT 1 FROM records own
                               WHERE own.user_id = $2 AND own.kind = 'projects'
                                 AND own.id = list_members.list_id AND own.data IS NOT NULL)
             RETURNING list_id",
        )
        .bind(invitation)
        .bind(user)
        .fetch_optional(&mut *transaction)
        .await;
        let list = match joined {
            Ok(Some(list)) => list,
            // The row was there a moment ago: either it was withdrawn, or the caller owns the id.
            Ok(None) => {
                let open: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM list_members
                                    WHERE id = $1 AND user_id = $2 AND accepted_at IS NULL)",
                )
                .bind(invitation)
                .bind(user)
                .fetch_one(&mut *transaction)
                .await
                .map_err(failed)?;
                return Ok(if open { Joined::Clash } else { Joined::Missing });
            }
            Err(error) if is_unique(&error) => return Ok(Joined::Clash),
            Err(error) => return Err(failed(error)),
        };
        // The new member's devices pull what is above their cursor, so the list's records move
        // there. The owner's devices pull them again and find nothing new.
        sqlx::query(
            "UPDATE records SET seq = nextval('records_seq') WHERE user_id = $1 AND list_id = $2",
        )
        .bind(owner)
        .bind(&list)
        .execute(&mut *transaction)
        .await
        .map_err(failed)?;
        transaction.commit().await.map_err(failed)?;
        Ok(Joined::Done)
    }
}

/// RSAuth's result was provisional until both sets of writes committed. Ask the device to
/// re-read the group before retrying a deadlock or serialization failure after its key step.
fn transaction_errors(
    operation: &'static str,
    changes_keys: bool,
) -> impl Fn(sqlx::Error) -> DomainError + Copy + Send {
    move |error| {
        if changes_keys
            && matches!(
                error
                    .as_database_error()
                    .and_then(sqlx::error::DatabaseError::code)
                    .as_deref(),
                Some("40P01" | "40001")
            )
        {
            DomainError::business_rule(
                "The group keys changed. Read the list again.",
                "SHARING_CONFLICT",
            )
        } else {
            lock_error(operation, error)
        }
    }
}

fn counted(rows: i64) -> usize {
    usize::try_from(rows).unwrap_or(usize::MAX)
}

fn is_unique(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
}

#[async_trait]
impl ShareRepository for SqlxShareRepository {
    async fn inventory(
        &self,
        user: Uuid,
        group: Uuid,
        limits: InventoryLimits,
    ) -> DomainResult<Option<ListInventory>> {
        inventory::read(&self.pool, user, group, limits).await
    }

    async fn clean_keys(
        &self,
        owner: Uuid,
        absent: &[(String, Uuid)],
        keys: KeyStep,
    ) -> DomainResult<()> {
        let failed = transaction_errors("database.shares.keys.cleanup.failed", true);
        let mut transaction = self.start(&[owner], keys, failed).await?;
        // Invitations use the same owner lock, including those that carry no key change.
        let (groups, people): (Vec<_>, Vec<_>) = absent
            .iter()
            .map(|(group, user)| (group.as_str(), *user))
            .unzip();
        let conflict: bool = sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM UNNEST($2::text[], $3::uuid[]) AS expected(group_id, user_id)
               LEFT JOIN records list ON list.user_id = $1 AND list.kind = 'projects'
                 AND list.group_id = expected.group_id
               LEFT JOIN list_members member ON member.owner_id = $1
                 AND member.list_id = list.id AND member.user_id = expected.user_id
               WHERE list.id IS NULL OR member.user_id IS NOT NULL
             )",
        )
        .bind(owner)
        .bind(groups)
        .bind(people)
        .fetch_one(&mut *transaction)
        .await
        .map_err(failed)?;
        if conflict {
            transaction.rollback().await.map_err(failed)?;
            return Err(DomainError::business_rule(
                "The list's memberships changed. Read the list again.",
                "LIST_MEMBERS_CHANGED",
            ));
        }
        transaction.commit().await.map_err(failed)?;
        Ok(())
    }

    async fn access(&self, user: Uuid, list: &str) -> DomainResult<Option<Access>> {
        let row: Option<(Uuid, String, bool, Option<String>)> = sqlx::query_as(
            "SELECT owner, role, inbox, group_id FROM (
               SELECT user_id AS owner, 'owner' AS role,
                      COALESCE((data ->> 'inbox')::boolean, false) AS inbox,
                      group_id
               FROM records
               WHERE user_id = $1 AND kind = 'projects' AND id = $2 AND list_id IS NOT NULL
               UNION ALL
               SELECT member.owner_id, member.role, false, list.group_id
               FROM list_members member
               JOIN records list ON list.user_id = member.owner_id AND list.kind = 'projects'
                AND list.id = member.list_id
               WHERE member.user_id = $1 AND member.list_id = $2
                 AND member.accepted_at IS NOT NULL AND member.list_id <> 'inbox'
             ) AS access ORDER BY role = 'owner' DESC LIMIT 1",
        )
        .bind(user)
        .bind(list)
        .fetch_optional(&self.pool)
        .await
        .map_err(query_error("database.shares.access.failed"))?;
        row.map(|(owner, role, inbox, group)| {
            Ok(Access {
                owner,
                role: role_of(&role)?,
                inbox,
                group,
            })
        })
        .transpose()
    }

    async fn members(&self, owner: Uuid, list: &str) -> DomainResult<Vec<Member>> {
        let rows: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
            "SELECT user_id, role, CASE WHEN accepted_at IS NULL THEN invited_as END
             FROM list_members WHERE owner_id = $1 AND list_id = $2 ORDER BY created_at, id",
        )
        .bind(owner)
        .bind(list)
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.shares.members.failed"))?;
        rows.into_iter()
            .map(|(user, role, invited_as)| {
                let role = role_of(&role)?;
                Ok(Member {
                    user,
                    role,
                    invited_as,
                })
            })
            .collect()
    }

    async fn invite(
        &self,
        owner: Uuid,
        list: &str,
        member: &NewMember,
        keys: KeyStep,
    ) -> DomainResult<bool> {
        let failed = transaction_errors("database.shares.invite.failed", !keys.is_empty());
        let mut transaction = self.begin_invitations(member.user).await?;
        // The lock on the invitations of this account keeps the counts true until the commit.
        let (sender, total): (i64, i64) = sqlx::query_as(
            "SELECT count(*) FILTER (WHERE owner_id = $2), count(*) FROM list_members
             WHERE user_id = $1 AND accepted_at IS NULL",
        )
        .bind(member.user)
        .bind(owner)
        .fetch_one(&mut *transaction)
        .await
        .map_err(failed)?;
        OpenInvitations {
            sender: counted(sender),
            total: counted(total),
        }
        .check()?;
        Self::start_changes(&mut transaction, &[owner], keys, failed).await?;
        let added = sqlx::query(
            "INSERT INTO list_members (owner_id, list_id, user_id, role, invited_as)
             SELECT user_id, id, $3, $4, $5 FROM records
             WHERE user_id = $1 AND kind = 'projects' AND id = $2 AND list_id IS NOT NULL
               AND id <> 'inbox' AND data -> 'inbox' IS DISTINCT FROM 'true'::jsonb
             ON CONFLICT (owner_id, list_id, user_id) DO NOTHING",
        )
        .bind(owner)
        .bind(list)
        .bind(member.user)
        .bind(member.role.as_str())
        .bind(&member.invited_as)
        .execute(&mut *transaction)
        .await
        .map_err(failed)?
        .rows_affected();
        if added == 0 {
            transaction.rollback().await.map_err(failed)?;
            return Ok(false);
        }
        transaction.commit().await.map_err(failed)?;
        Ok(true)
    }

    async fn set_role(
        &self,
        owner: Uuid,
        list: &str,
        user: Uuid,
        role: Role,
    ) -> DomainResult<bool> {
        let failed = transaction_errors("database.shares.role.failed", false);
        // Under the member's lock too: a push of theirs in flight ends under the old role first.
        let mut transaction = self.start(&[owner, user], KeyStep::none(), failed).await?;
        let changed = sqlx::query(
            "UPDATE list_members SET role = $4
             WHERE owner_id = $1 AND list_id = $2 AND user_id = $3",
        )
        .bind(owner)
        .bind(list)
        .bind(user)
        .bind(role.as_str())
        .execute(&mut *transaction)
        .await
        .map_err(failed)?
        .rows_affected();
        transaction.commit().await.map_err(failed)?;
        Ok(changed > 0)
    }

    async fn remove(
        &self,
        owner: Uuid,
        list: &str,
        user: Uuid,
        keys: KeyStep,
    ) -> DomainResult<bool> {
        let failed = transaction_errors("database.shares.remove.failed", !keys.is_empty());
        let mut transaction = self.start(&[owner, user], keys, failed).await?;
        let removed = sqlx::query(
            "DELETE FROM list_members WHERE owner_id = $1 AND list_id = $2 AND user_id = $3",
        )
        .bind(owner)
        .bind(list)
        .bind(user)
        .execute(&mut *transaction)
        .await
        .map_err(failed)?
        .rows_affected();
        if removed == 0 {
            transaction.rollback().await.map_err(failed)?;
            return Ok(false);
        }
        transaction.commit().await.map_err(failed)?;
        Ok(true)
    }

    async fn invitations(&self, user: Uuid, offset: usize) -> DomainResult<Vec<Invitation>> {
        self.open(user, None, offset).await
    }

    async fn invitation(&self, user: Uuid, id: Uuid) -> DomainResult<Option<Invitation>> {
        Ok(self.open(user, Some(id), 0).await?.pop())
    }

    async fn invitation_count(&self, user: Uuid) -> DomainResult<usize> {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM list_members WHERE user_id = $1 AND accepted_at IS NULL",
        )
        .bind(user)
        .fetch_one(&self.pool)
        .await
        .map_err(query_error("database.shares.invitations.failed"))?;
        Ok(counted(count))
    }

    async fn accept(&self, user: Uuid, invitation: Uuid, keys: KeyStep) -> DomainResult<Joined> {
        self.join(user, invitation, keys).await
    }

    async fn decline(&self, user: Uuid, invitation: Uuid) -> DomainResult<bool> {
        let declined = sqlx::query(
            "DELETE FROM list_members WHERE id = $1 AND user_id = $2 AND accepted_at IS NULL",
        )
        .bind(invitation)
        .bind(user)
        .execute(&self.pool)
        .await
        .map_err(query_error("database.shares.decline.failed"))?
        .rows_affected();
        Ok(declined > 0)
    }
}
