//! `sqlx` implementation of the core [`RecordRepository`]: one transaction per sync request,
//! ordered against writes with transaction-scoped advisory locks. `seq` comes from the global
//! `records_seq` sequence.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::{fmt, sync::Arc};

use async_trait::async_trait;
use rsauth::JobVault;
use serde_json::Value;
use sqlx::{Acquire, PgConnection, Postgres, Transaction};
use taskies_core::domains::sync::repositories::{CheckedVault, SharedTransaction, VaultStatus};
use taskies_core::{
    DomainError, DomainResult, Kind, PULL_BYTES, QUOTA_EXCEEDED, RawData, Record, RecordRepository,
    RecordTransaction, Role, Share, Status, Write,
};
use uuid::Uuid;

use crate::repositories::groups::GroupKeys;
use crate::repositories::query_error;
use crate::types::DbPool;

/// The first key of the two-key advisory locks that serialize one user's sync requests
/// (`"task"` in ASCII). Two-key locks never collide with single-key ones such as rsauth's.
const LOCK_CLASS: i32 = 0x7461_736b;

#[derive(Clone, Copy)]
enum AccountLock {
    Shared,
    Exclusive,
}

#[derive(Clone)]
pub struct SqlxRecordRepository {
    pool: DbPool,
    quota: i64,
    group_keys: Option<Arc<dyn GroupKeys>>,
}

impl fmt::Debug for SqlxRecordRepository {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SqlxRecordRepository")
            .finish_non_exhaustive()
    }
}

impl SqlxRecordRepository {
    pub const DEFAULT_RECORD_QUOTA: i64 = 256 * 1024 * 1024;

    pub fn new(pool: DbPool) -> Self {
        Self::with_record_quota(pool, Self::DEFAULT_RECORD_QUOTA)
    }

    /// Storage budget per owner, independent of the attachment quota.
    pub fn with_record_quota(pool: DbPool, quota: i64) -> Self {
        Self {
            pool,
            quota,
            group_keys: None,
        }
    }

    pub fn with_group_keys(mut self, group_keys: Arc<dyn GroupKeys>) -> Self {
        self.group_keys = Some(group_keys);
        self
    }

    async fn start(
        &self,
        user: Uuid,
        groups: &[String],
        users: &[Uuid],
        lock: AccountLock,
        key: &'static str,
    ) -> DomainResult<(Transaction<'static, Postgres>, HashMap<String, VaultStatus>)> {
        let mut transaction = self.pool.begin().await.map_err(query_error(key))?;
        if matches!(lock, AccountLock::Shared) {
            sqlx::query("SET TRANSACTION READ ONLY")
                .execute(&mut *transaction)
                .await
                .map_err(query_error(key))?;
        }
        // Group changes and record writes must take these locks in the same order.
        let held = match &self.group_keys {
            Some(port) if !groups.is_empty() => port.hold(&mut transaction, user, groups).await?,
            _ => HashMap::new(),
        };
        lock_accounts(&mut transaction, users, lock)
            .await
            .map_err(|error| lock_error(key, error))?;
        Ok((transaction, held))
    }
    async fn start_shared(
        &self,
        user: Uuid,
        groups: &[String],
        lock: AccountLock,
    ) -> DomainResult<(Transaction<'static, Postgres>, HashMap<String, VaultStatus>)> {
        let failed = query_error("database.records.begin.failed");
        // Joining a list takes the user's lock, so the owners read under it are final. They are
        // needed before it, though, to take every lock in one order.
        let mut connection = self.pool.acquire().await.map_err(failed)?;
        let mut known = owners(&mut connection, user).await.map_err(failed)?;
        drop(connection);
        loop {
            let mut users = known.clone();
            users.push(user);
            let (mut transaction, group_keys) = self
                .start(user, groups, &users, lock, "database.records.begin.failed")
                .await?;
            let current = owners(&mut transaction, user).await.map_err(failed)?;
            if current.iter().all(|owner| known.contains(owner)) {
                return Ok((transaction, group_keys));
            }
            known = current;
        }
    }
}

pub(crate) fn lock_error(key: &'static str, error: sqlx::Error) -> DomainError {
    if error
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code)
        .as_deref()
        == Some("55P03")
    {
        return DomainError::business_rule(
            "The account is busy. Try again shortly.",
            "ACCOUNT_BUSY",
        );
    }
    query_error(key)(error)
}

/// Takes the sync locks of these users until the transaction ends, always in the same order, so
/// transactions that need several never wait for each other in a circle.
pub(crate) async fn lock_users(
    connection: &mut PgConnection,
    users: &[Uuid],
) -> Result<(), sqlx::Error> {
    lock_accounts(connection, users, AccountLock::Exclusive).await
}

async fn lock_accounts(
    connection: &mut PgConnection,
    users: &[Uuid],
    lock: AccountLock,
) -> Result<(), sqlx::Error> {
    // Bound time waiting on this connection, then reset automatically at transaction end.
    sqlx::query("SET LOCAL lock_timeout = '2s'")
        .execute(&mut *connection)
        .await?;
    sqlx::query(
        "SELECT CASE WHEN $3 THEN pg_advisory_xact_lock_shared($1, key)
                     ELSE pg_advisory_xact_lock($1, key) END FROM (
           SELECT DISTINCT hashtext(id::text) AS key FROM UNNEST($2::uuid[]) AS id ORDER BY key
         ) AS keys",
    )
    .bind(LOCK_CLASS)
    .bind(users)
    .bind(matches!(lock, AccountLock::Shared))
    .execute(connection)
    .await?;
    Ok(())
}

/// The owners of the lists a user joined.
async fn owners(connection: &mut PgConnection, user: Uuid) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT DISTINCT owner_id FROM list_members \
         WHERE user_id = $1 AND accepted_at IS NOT NULL",
    )
    .bind(user)
    .fetch_all(connection)
    .await
}

#[derive(sqlx::FromRow)]
struct RecordRow {
    kind: String,
    id: String,
    data: Option<Value>,
    seq: i64,
    updated_at: i64,
}

impl TryFrom<RecordRow> for Record {
    type Error = DomainError;

    fn try_from(row: RecordRow) -> Result<Self, Self::Error> {
        let kind = row
            .kind
            .parse::<Kind>()
            .map_err(|kind| DomainError::internal("database.records.kind.unknown", kind))?;
        Ok(Self {
            kind,
            id: row.id,
            data: row.data,
            seq: row.seq,
            updated_at: row.updated_at,
        })
    }
}

/// A record in the account of the owner of a shared list.
#[derive(sqlx::FromRow)]
struct SharedRow {
    user_id: Uuid,
    #[sqlx(flatten)]
    record: RecordRow,
}

#[derive(sqlx::FromRow)]
struct PulledRow {
    shared: bool,
    kind: String,
    id: String,
    data: Option<String>,
    seq: i64,
    updated_at: i64,
}

pub(crate) fn role_of(value: &str) -> DomainResult<Role> {
    value
        .parse()
        .map_err(|role: String| DomainError::internal("database.shares.role.unknown", role))
}

fn to_records(rows: Vec<RecordRow>) -> DomainResult<Vec<Record>> {
    rows.into_iter().map(Record::try_from).collect()
}

#[async_trait]
impl RecordRepository for SqlxRecordRepository {
    async fn begin(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        let (transaction, _) = self.begin_job(user, &[]).await?;
        Ok(transaction)
    }

    async fn begin_restore(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        let key = "database.records.restore.failed";
        let (mut transaction, _) = self
            .start(user, &[], &[user], AccountLock::Exclusive, key)
            .await?;
        sqlx::query("SET LOCAL statement_timeout = '2min'")
            .execute(&mut *transaction)
            .await
            .map_err(query_error(key))?;
        Ok(Box::new(SqlxRecordTransaction {
            transaction,
            user,
            quota: self.quota,
        }))
    }

    async fn begin_job(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction> {
        let (transaction, held) = self
            .start(
                user,
                groups,
                &[user],
                AccountLock::Exclusive,
                "database.records.begin.failed",
            )
            .await?;
        Ok((
            Box::new(SqlxRecordTransaction {
                transaction,
                user,
                quota: self.quota,
            }),
            held,
        ))
    }

    async fn begin_shared(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction> {
        let (transaction, held) = self
            .start_shared(user, groups, AccountLock::Exclusive)
            .await?;
        Ok((
            Box::new(SqlxRecordTransaction {
                transaction,
                user,
                quota: self.quota,
            }),
            held,
        ))
    }

    async fn begin_pull(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        let (transaction, _) = self.start_shared(user, &[], AccountLock::Shared).await?;
        Ok(Box::new(SqlxRecordTransaction {
            transaction,
            user,
            quota: self.quota,
        }))
    }

    async fn begin_vault_job(
        &self,
        user: Uuid,
        groups: &[String],
        shared: bool,
        job: &JobVault,
    ) -> DomainResult<Option<(SharedTransaction, CheckedVault)>> {
        if job.user().as_uuid() != user {
            return Ok(None);
        }
        let checker = self.group_keys.as_ref().ok_or_else(|| {
            DomainError::internal(
                "database.vault.job.unavailable",
                "No RSAuth job checker is configured",
            )
        })?;
        let (mut transaction, held) = if shared {
            self.start_shared(user, groups, AccountLock::Exclusive)
                .await?
        } else {
            self.start(
                user,
                groups,
                &[user],
                AccountLock::Exclusive,
                "database.records.begin.failed",
            )
            .await?
        };
        let Some(checked) = checker.check_job(&mut transaction, job).await? else {
            return Ok(None);
        };
        Ok(Some((
            (
                Box::new(SqlxRecordTransaction {
                    transaction,
                    user,
                    quota: self.quota,
                }),
                held,
            ),
            checked,
        )))
    }

    async fn status(&self, user: Uuid) -> DomainResult<Status> {
        let rows: Vec<(String, i64, i64)> = sqlx::query_as(
            "SELECT kind, count(*) FILTER (WHERE data IS NOT NULL), max(seq) \
             FROM records WHERE user_id = $1 GROUP BY kind",
        )
        .bind(user)
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.records.status.failed"))?;

        let mut status = Status::default();
        for (kind, count, seq) in rows {
            let kind = kind
                .parse::<Kind>()
                .map_err(|kind| DomainError::internal("database.records.kind.unknown", kind))?;
            status.seq = status.seq.max(seq);
            if count > 0 {
                status.counts.insert(kind, count);
            }
        }
        Ok(status)
    }

    async fn clear(&self, user: Uuid) -> DomainResult<u64> {
        let key = "database.records.clear.failed";
        let (mut transaction, _) = self
            .start(user, &[], &[user], AccountLock::Exclusive, key)
            .await?;
        let deleted = sqlx::query("DELETE FROM records WHERE user_id = $1")
            .bind(user)
            .execute(&mut *transaction)
            .await
            .map_err(query_error(key))?
            .rows_affected();
        transaction.commit().await.map_err(query_error(key))?;
        Ok(deleted)
    }

    async fn snapshot(&self, user: Uuid, limit: u64) -> DomainResult<Option<Vec<Record>>> {
        // One statement reads one consistent snapshot, and takes no lock sync waits for. Past the
        // limit the data stays in the database, and one row comes back without it.
        let rows: Vec<RecordRow> = sqlx::query_as(
            "SELECT kind, id, CASE WHEN fits THEN data END AS data, seq, updated_at FROM (
               SELECT kind, id, data, seq, updated_at,
                 row_number() OVER (ORDER BY kind, id) AS position,
                 sum(octet_length(data::text) + octet_length(id) + 128) OVER () <= $2 AS fits
               FROM records WHERE user_id = $1 AND data IS NOT NULL
             ) live
             WHERE fits OR position = 1 ORDER BY kind, id",
        )
        .bind(user)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.records.snapshot.failed"))?;
        if rows.first().is_some_and(|row| row.data.is_none()) {
            return Ok(None);
        }
        to_records(rows).map(Some)
    }

    async fn find(&self, user: Uuid, kind: Kind, id: &str) -> DomainResult<Option<Record>> {
        let key = "database.records.find.failed";
        let row: Option<RecordRow> = sqlx::query_as(
            "SELECT kind, id, data, seq, updated_at FROM records \
             WHERE user_id = $1 AND kind = $2 AND id = $3",
        )
        .bind(user)
        .bind(kind.as_str())
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(query_error(key))?;
        row.map(Record::try_from).transpose()
    }

    async fn groups(&self, user: Uuid, keys: &[(Kind, String)]) -> DomainResult<Vec<String>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let (kinds, ids): (Vec<_>, Vec<_>) = keys
            .iter()
            .map(|(kind, id)| (kind.as_str(), id.as_str()))
            .unzip();
        sqlx::query_scalar(
            "SELECT DISTINCT data ->> 'group' FROM records
             WHERE user_id = $1 AND (kind, id) IN (SELECT * FROM UNNEST($2::text[], $3::text[]))
               AND data ? 'shared' AND data ->> 'group' IS NOT NULL",
        )
        .bind(user)
        .bind(kinds)
        .bind(ids)
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.records.groups.failed"))
    }

    async fn ids(&self, user: Uuid, kind: Kind) -> DomainResult<Vec<String>> {
        sqlx::query_scalar(
            "SELECT id FROM records WHERE user_id = $1 AND kind = $2 AND data IS NOT NULL",
        )
        .bind(user)
        .bind(kind.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.records.ids.failed"))
    }

    async fn attachment_cleanup_index(
        &self,
        user: Uuid,
    ) -> DomainResult<Vec<(String, Option<i64>)>> {
        sqlx::query_as(
            "SELECT id, attachment_deleted_at FROM records WHERE user_id = $1 AND kind = 'attachments'",
        )
        .bind(user)
        .fetch_all(&self.pool)
        .await
        .map_err(query_error("database.records.attachment-cleanup-index.failed"))
    }
}

struct SqlxRecordTransaction {
    quota: i64,
    transaction: Transaction<'static, Postgres>,
    user: Uuid,
}

// The first write creates the owner's counter. The records triggers update
// it inside the same savepoint as the batch, including shared writes.
async fn usage(connection: &mut PgConnection, owner: Uuid) -> DomainResult<i64> {
    sqlx::query_scalar("SELECT bytes FROM record_usage WHERE user_id = $1")
        .bind(owner)
        .fetch_optional(connection)
        .await
        .map(Option::unwrap_or_default)
        .map_err(query_error("database.records.usage.failed"))
}

impl SqlxRecordTransaction {
    async fn write_batch(
        &mut self,
        owner: Uuid,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>> {
        if writes.is_empty() {
            return Ok(Vec::new());
        }
        // The transaction holds the owner's advisory lock, including shared edits.
        // Roll back just these writes even if a caller catches the error and commits.
        let failed = query_error("database.records.write.failed");
        let before = usage(&mut self.transaction, owner).await?;
        let mut batch = self.transaction.begin().await.map_err(failed)?;
        let kinds: Vec<&str> = writes.iter().map(|write| write.kind.as_str()).collect();
        let ids: Vec<&str> = writes.iter().map(|write| write.id.as_str()).collect();
        let data: Vec<Option<String>> = writes
            .iter()
            .map(|write| write.data.as_ref().map(Value::to_string))
            .collect();
        let metadata: Vec<Option<String>> = writes
            .iter()
            .map(|write| metadata.get(&write.id).map(Value::to_string))
            .collect();
        let times: Vec<i64> = writes.iter().map(|write| write.updated_at).collect();

        let rows: Vec<(String, String, i64)> = sqlx::query_as(
            "INSERT INTO records (user_id, kind, id, data, seq, updated_at, paired_deletion, paired_receipt,
                                  attachment_deleted_at)
             SELECT $1, change.kind, change.id, change.data::jsonb, nextval('records_seq'),
                    change.updated_at,
                    CASE WHEN change.kind = 'tasks' AND change.data IS NULL THEN
                        COALESCE(previous.paired_deletion, change.metadata::jsonb)
                    END,
                    CASE WHEN change.kind = 'tasks' AND change.data IS NOT NULL THEN
                        COALESCE(change.metadata::jsonb, previous.paired_receipt)
                    END,
                    CASE WHEN change.kind = 'attachments' AND change.data IS NULL THEN
                        COALESCE(previous.attachment_deleted_at,
                                 (EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint)
                    END
             FROM UNNEST($2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[])
                  WITH ORDINALITY AS change (kind, id, data, updated_at, metadata, position)
             LEFT JOIN records previous ON previous.user_id = $1
                AND previous.kind = change.kind AND previous.id = change.id
             ORDER BY change.position
             ON CONFLICT (user_id, kind, id) DO UPDATE
             SET data = EXCLUDED.data, seq = EXCLUDED.seq, updated_at = EXCLUDED.updated_at,
                 paired_deletion = EXCLUDED.paired_deletion, paired_receipt = EXCLUDED.paired_receipt,
                 attachment_deleted_at = EXCLUDED.attachment_deleted_at
             RETURNING kind, id, seq",
        )
        .bind(owner)
        .bind(kinds)
        .bind(ids)
        .bind(data)
        .bind(times)
        .bind(metadata)
        .fetch_all(&mut *batch)
        .await
        .map_err(query_error("database.records.write.failed"))?;

        let after = usage(&mut batch, owner).await?;
        if after > self.quota && after > before {
            batch.rollback().await.map_err(failed)?;
            return Err(DomainError::business_rule(
                "Record storage is full. Remove unused records to make room.",
                QUOTA_EXCEEDED,
            )
            .with_context("used", before)
            .with_context("quota", self.quota));
        }
        batch.commit().await.map_err(failed)?;

        let seqs: HashMap<(String, String), i64> = rows
            .into_iter()
            .map(|(kind, id, seq)| ((kind, id), seq))
            .collect();
        writes
            .iter()
            .map(|write| {
                seqs.get(&(write.kind.as_str().to_owned(), write.id.clone()))
                    .copied()
                    .ok_or_else(|| {
                        DomainError::internal("database.records.write.missing", write.id.clone())
                    })
            })
            .collect()
    }
}

#[async_trait]
impl RecordTransaction for SqlxRecordTransaction {
    async fn lock_backup(&mut self, id: Uuid) -> DomainResult<bool> {
        sqlx::query("SELECT id FROM backups WHERE user_id = $1 AND id = $2 FOR SHARE")
            .bind(self.user)
            .bind(id)
            .fetch_optional(&mut *self.transaction)
            .await
            .map(|row| row.is_some())
            .map_err(|error| lock_error("database.backups.lock.failed", error))
    }

    async fn lock(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        self.lock_in(self.user, keys).await
    }

    async fn lock_in(&mut self, owner: Uuid, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let (kinds, ids): (Vec<&str>, Vec<&str>) = keys
            .iter()
            .map(|(kind, id)| (kind.as_str(), id.as_str()))
            .unzip();
        let rows: Vec<RecordRow> = sqlx::query_as(
            "SELECT kind, id, data, seq, updated_at FROM records \
             WHERE user_id = $1 \
               AND (kind, id) IN (SELECT * FROM UNNEST($2::text[], $3::text[])) \
             FOR UPDATE",
        )
        .bind(owner)
        .bind(kinds)
        .bind(ids)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.records.lock.failed"))?;
        to_records(rows)
    }

    async fn generation(&mut self) -> DomainResult<i64> {
        sqlx::query_scalar("SELECT coalesce(max(seq), 0) FROM records WHERE user_id = $1")
            .bind(self.user)
            .fetch_one(&mut *self.transaction)
            .await
            .map_err(query_error("database.records.generation.failed"))
    }

    async fn owned_page(
        &mut self,
        kind: Kind,
        list: Option<&str>,
        after: i64,
        limit: usize,
    ) -> DomainResult<Vec<Record>> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let query = match list {
            Some(list) => sqlx::query_as(
                "SELECT kind, id, data, seq, updated_at FROM records
                 WHERE user_id = $1 AND kind = $2 AND seq > $3 AND data IS NOT NULL
                   AND list_id = $5 ORDER BY seq LIMIT $4",
            )
            .bind(self.user)
            .bind(kind.as_str())
            .bind(after)
            .bind(limit)
            .bind(list),
            None => sqlx::query_as(
                "SELECT kind, id, data, seq, updated_at FROM records
                 WHERE user_id = $1 AND kind = $2 AND seq > $3 AND data IS NOT NULL
                   AND list_id IS NULL ORDER BY seq LIMIT $4",
            )
            .bind(self.user)
            .bind(kind.as_str())
            .bind(after)
            .bind(limit),
        };
        let rows = query
            .fetch_all(&mut *self.transaction)
            .await
            .map_err(query_error("database.records.page.failed"))?;
        to_records(rows)
    }

    async fn paired_proof(&mut self, id: &str) -> DomainResult<Option<Value>> {
        sqlx::query_scalar("SELECT paired_deletion FROM records
            WHERE user_id = $1 AND kind = 'tasks' AND id = $2 AND data IS NULL AND paired_deletion IS NOT NULL")
            .bind(self.user).bind(id).fetch_optional(&mut *self.transaction).await
            .map_err(query_error("database.paired_deletion.find.failed"))
    }

    async fn paired_receipts(&mut self, ids: &[String]) -> DomainResult<BTreeMap<String, Value>> {
        if ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let rows: Vec<(String, Value)> = sqlx::query_as(
            "SELECT id, paired_receipt FROM records
             WHERE user_id = $1 AND kind = 'tasks' AND id = ANY($2) AND paired_receipt IS NOT NULL",
        )
        .bind(self.user)
        .bind(ids)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.paired_receipts.failed"))?;
        Ok(rows.into_iter().collect())
    }

    async fn write_paired(
        &mut self,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>> {
        self.write_batch(self.user, writes, metadata).await
    }

    async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.write_in(self.user, writes).await
    }

    async fn write_in(&mut self, owner: Uuid, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.write_batch(owner, writes, &BTreeMap::new()).await
    }

    async fn pull(&mut self, after: i64, skip: &[i64], limit: usize) -> DomainResult<Vec<Record>> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows: Vec<RecordRow> = sqlx::query_as(
            "SELECT kind, id, data, seq, updated_at FROM records \
             WHERE user_id = $1 AND seq > $2 AND NOT (seq = ANY($3::bigint[])) \
             ORDER BY seq LIMIT $4",
        )
        .bind(self.user)
        .bind(after)
        .bind(skip)
        .bind(limit)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.records.pull.failed"))?;
        to_records(rows)
    }

    async fn shares(&mut self) -> DomainResult<Vec<Share>> {
        let rows: Vec<(Uuid, String, String, Option<String>, Vec<Uuid>)> = sqlx::query_as(
            "SELECT member.owner_id, member.list_id, member.role, list.group_id, '{}'::uuid[]
             FROM list_members member
             JOIN records list ON list.user_id = member.owner_id AND list.kind = 'projects'
              AND list.id = member.list_id
             WHERE member.user_id = $1 AND member.accepted_at IS NOT NULL AND member.list_id <> 'inbox'
               AND NOT EXISTS (SELECT 1 FROM records own
                               WHERE own.user_id = $1 AND own.kind = 'projects'
                                 AND own.id = member.list_id AND own.data IS NOT NULL)
             UNION ALL
             SELECT list.user_id, list.id, 'owner', list.group_id, people.ids
             FROM records list
             CROSS JOIN LATERAL (
               SELECT COALESCE(array_agg(user_id ORDER BY created_at, id), '{}') AS ids
               FROM list_members WHERE owner_id = list.user_id AND list_id = list.id
             ) people
             WHERE list.user_id = $1 AND list.kind = 'projects' AND list.list_id IS NOT NULL
               AND list.id <> 'inbox' AND people.ids <> '{}'
             ORDER BY 2",
        )
        .bind(self.user)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.shares.list.failed"))?;
        rows.into_iter()
            .map(|(owner, list, role, group, people)| {
                Ok(Share {
                    owner,
                    list,
                    role: role_of(&role)?,
                    group,
                    people,
                })
            })
            .collect()
    }

    async fn shared_records(
        &mut self,
        keys: &[(Kind, String)],
    ) -> DomainResult<Vec<(Uuid, Record)>> {
        let (kinds, ids): (Vec<&str>, Vec<&str>) = keys
            .iter()
            .map(|(kind, id)| (kind.as_str(), id.as_str()))
            .unzip();
        let rows: Vec<SharedRow> = sqlx::query_as(
            "SELECT record.user_id, record.kind, record.id, record.data, record.seq,
                    record.updated_at
             FROM list_members member
             JOIN records record ON record.user_id = member.owner_id
              AND record.list_id = member.list_id
             WHERE member.user_id = $1 AND member.accepted_at IS NOT NULL AND member.list_id <> 'inbox'
               AND (record.kind, record.id) IN (SELECT * FROM UNNEST($2::text[], $3::text[]))
             ORDER BY member.accepted_at, member.id
             FOR UPDATE OF record",
        )
        .bind(self.user)
        .bind(kinds)
        .bind(ids)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.shares.records.failed"))?;
        let mut found = HashSet::new();
        rows.into_iter()
            .filter(|row| found.insert((row.record.kind.clone(), row.record.id.clone())))
            .map(|row| Ok((row.user_id, row.record.try_into()?)))
            .collect()
    }

    async fn departed(&mut self, lists: &[String]) -> DomainResult<Vec<String>> {
        sqlx::query_scalar(
            "SELECT id FROM record_exits gone
             WHERE user_id = $1 AND kind = 'projects' AND id = ANY($2)
               AND NOT EXISTS (SELECT 1 FROM records own
                               WHERE own.user_id = $1 AND own.kind = 'projects'
                                 AND own.id = gone.id AND own.data IS NOT NULL)",
        )
        .bind(self.user)
        .bind(lists)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.shares.departed.failed"))
    }

    async fn pull_shared(
        &mut self,
        after: i64,
        skip: &[i64],
        limit: usize,
    ) -> DomainResult<Vec<(bool, Record<RawData>)>> {
        // What the user can reach has at most one live record per kind and id: their own, or
        // else the one in the list they joined first (two owners may use the same id). A deletion
        // is left out while there is one, since the record that replaced it (a move between
        // lists) may be one the device just pushed.
        // Return the row crossing the byte limit as lookahead. Always include a second
        // row when available, even if a historical first row exceeds the whole budget.
        let rows: Vec<PulledRow> = sqlx::query_as(
            "WITH joined AS NOT MATERIALIZED (
               SELECT owner_id, list_id, accepted_at, id FROM list_members
               WHERE user_id = $1 AND accepted_at IS NOT NULL AND list_id <> 'inbox'
             ), shared AS NOT MATERIALIZED (
               SELECT record.kind, record.id, record.data, record.seq, record.updated_at,
                      record.user_id, record.list_id
               FROM joined member
               JOIN records record ON record.user_id = member.owner_id
                AND record.list_id = member.list_id
               WHERE NOT EXISTS (SELECT 1 FROM records own
                                 WHERE own.user_id = $1 AND own.kind = record.kind
                                   AND own.id = record.id AND own.data IS NOT NULL)
                 AND NOT EXISTS (SELECT 1 FROM list_members earlier
                                 JOIN records twin ON twin.user_id = earlier.owner_id
                                  AND twin.kind = record.kind AND twin.id = record.id
                                  AND twin.list_id = earlier.list_id
                                 WHERE earlier.user_id = $1 AND earlier.list_id <> 'inbox'
                                   AND (earlier.accepted_at, earlier.id)
                                     < (member.accepted_at, member.id))
             ), pulled AS (
               (SELECT false AS shared, kind, id, data, seq, updated_at FROM records own
               WHERE user_id = $1 AND seq > $2 AND NOT (seq = ANY($3::bigint[]))
                 AND (data IS NOT NULL OR NOT EXISTS (
                   SELECT 1 FROM shared WHERE shared.kind = own.kind AND shared.id = own.id))
               ORDER BY seq LIMIT $4)
               UNION ALL
               (SELECT true, rows.kind, rows.id, rows.data, rows.seq, rows.updated_at
               FROM joined member
               CROSS JOIN LATERAL (
                 SELECT kind, id, data, seq, updated_at FROM shared
                 WHERE user_id = member.owner_id AND list_id = member.list_id
                   AND seq > $2 AND NOT (seq = ANY($3::bigint[]))
                 ORDER BY seq LIMIT $4
               ) rows
               ORDER BY seq LIMIT $4)
               UNION ALL
               (SELECT false, kind, id, NULL, seq, 0 FROM record_exits gone
               WHERE user_id = $1 AND seq > $2 AND NOT (seq = ANY($3::bigint[]))
                 AND NOT EXISTS (SELECT 1 FROM shared
                                 WHERE shared.kind = gone.kind AND shared.id = gone.id)
                 AND NOT EXISTS (SELECT 1 FROM records own
                                 WHERE own.user_id = $1 AND own.kind = gone.kind
                                   AND own.id = gone.id AND own.data IS NOT NULL)
               ORDER BY seq LIMIT $4)
             ), page AS (
               SELECT * FROM pulled ORDER BY seq LIMIT $4
             ), sized AS (
               SELECT *, row_number() OVER (ORDER BY seq) AS position,
                 sum(coalesce(octet_length(data::text), 0)) OVER (
                   ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
               ) AS prior_bytes FROM page
             )
             SELECT shared, kind, id, data::text AS data, seq, updated_at FROM sized
             WHERE position <= 2 OR prior_bytes <= $5
             ORDER BY seq",
        )
        .bind(self.user)
        .bind(after)
        .bind(skip)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .bind(PULL_BYTES as i64)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(query_error("database.records.pull.failed"))?;
        rows.into_iter()
            .map(|row| {
                let kind = row
                    .kind
                    .parse::<Kind>()
                    .map_err(|kind| DomainError::internal("database.records.kind.unknown", kind))?;
                let data = row
                    .data
                    .map(serde_json::value::RawValue::from_string)
                    .transpose()
                    .map_err(|error| {
                        DomainError::internal("database.records.data.invalid", error)
                    })?;
                Ok((
                    row.shared,
                    Record {
                        kind,
                        id: row.id,
                        data,
                        seq: row.seq,
                        updated_at: row.updated_at,
                    },
                ))
            })
            .collect()
    }

    async fn commit(self: Box<Self>) -> DomainResult<()> {
        self.transaction
            .commit()
            .await
            .map_err(query_error("database.records.commit.failed"))
    }
}

#[cfg(test)]
#[path = "../../../tests/unit/sqlx_record_repository.rs"]
mod tests;
