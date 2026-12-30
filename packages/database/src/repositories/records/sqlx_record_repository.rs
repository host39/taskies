//! `sqlx` implementation of the core [`RecordRepository`]: one transaction per sync request,
//! serialized per user with a transaction-scoped advisory lock, `seq` from the global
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
use crate::types::DbPool;

/// The first key of the two-key advisory locks that serialize one user's sync requests
/// (`"task"` in ASCII). Two-key locks never collide with single-key ones such as rsauth's.
const LOCK_CLASS: i32 = 0x7461_736b;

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
        key: &'static str,
    ) -> DomainResult<(Transaction<'static, Postgres>, HashMap<String, VaultStatus>)> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|error| DomainError::internal(key, error))?;
        // Group changes and record writes must take these locks in the same order.
        let held = match &self.group_keys {
            Some(port) if !groups.is_empty() => port.hold(&mut transaction, user, groups).await?,
            _ => HashMap::new(),
        };
        lock_users(&mut transaction, users)
            .await
            .map_err(|error| lock_error(key, error))?;
        Ok((transaction, held))
    }
    async fn start_shared(
        &self,
        user: Uuid,
        groups: &[String],
    ) -> DomainResult<(Transaction<'static, Postgres>, HashMap<String, VaultStatus>)> {
        let failed = |error| DomainError::internal("database.records.begin.failed", error);
        // Joining a list takes the user's lock, so the owners read under it are final. They are
        // needed before it, though, to take every lock in one order.
        let mut connection = self.pool.acquire().await.map_err(failed)?;
        let mut known = owners(&mut connection, user).await.map_err(failed)?;
        drop(connection);
        loop {
            let mut users = known.clone();
            users.push(user);
            let (mut transaction, group_keys) = self
                .start(user, groups, &users, "database.records.begin.failed")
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
    DomainError::internal(key, error)
}

/// Takes the sync locks of these users until the transaction ends, always in the same order, so
/// transactions that need several never wait for each other in a circle.
pub(crate) async fn lock_users(
    connection: &mut PgConnection,
    users: &[Uuid],
) -> Result<(), sqlx::Error> {
    // Bound time waiting on this connection, then reset automatically at transaction end.
    sqlx::query("SET LOCAL lock_timeout = '2s'")
        .execute(&mut *connection)
        .await?;
    sqlx::query(
        "SELECT pg_advisory_xact_lock($1, key) FROM (
           SELECT DISTINCT hashtext(id::text) AS key FROM UNNEST($2::uuid[]) AS id ORDER BY key
         ) AS keys",
    )
    .bind(LOCK_CLASS)
    .bind(users)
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

    async fn begin_job(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction> {
        let (transaction, held) = self
            .start(user, groups, &[user], "database.records.begin.failed")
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
        let (transaction, held) = self.start_shared(user, groups).await?;
        Ok((
            Box::new(SqlxRecordTransaction {
                transaction,
                user,
                quota: self.quota,
            }),
            held,
        ))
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
            self.start_shared(user, groups).await?
        } else {
            self.start(user, groups, &[user], "database.records.begin.failed")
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
        .map_err(|error| DomainError::internal("database.records.status.failed", error))?;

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
        let (mut transaction, _) = self.start(user, &[], &[user], key).await?;
        let deleted = sqlx::query("DELETE FROM records WHERE user_id = $1")
            .bind(user)
            .execute(&mut *transaction)
            .await
            .map_err(|error| DomainError::internal(key, error))?
            .rows_affected();
        transaction
            .commit()
            .await
            .map_err(|error| DomainError::internal(key, error))?;
        Ok(deleted)
    }

    async fn snapshot(&self, user: Uuid) -> DomainResult<Vec<Record>> {
        // One statement reads one consistent snapshot, and takes no lock sync waits for.
        let rows: Vec<RecordRow> = sqlx::query_as(
            "SELECT kind, id, data, seq, updated_at FROM records \
             WHERE user_id = $1 AND data IS NOT NULL ORDER BY kind, id",
        )
        .bind(user)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.records.snapshot.failed", error))?;
        to_records(rows)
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
        .map_err(|error| DomainError::internal(key, error))?;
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
        .map_err(|error| DomainError::internal("database.records.groups.failed", error))
    }

    async fn ids(&self, user: Uuid, kind: Kind) -> DomainResult<Vec<String>> {
        sqlx::query_scalar(
            "SELECT id FROM records WHERE user_id = $1 AND kind = $2 AND data IS NOT NULL",
        )
        .bind(user)
        .bind(kind.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.records.ids.failed", error))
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
        .map_err(|error| DomainError::internal("database.records.usage.failed", error))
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
        let failed = |error| DomainError::internal("database.records.write.failed", error);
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
            "INSERT INTO records (user_id, kind, id, data, seq, updated_at, paired_deletion, paired_receipt)
             SELECT $1, change.kind, change.id, change.data::jsonb, nextval('records_seq'),
                    change.updated_at,
                    CASE WHEN change.kind = 'tasks' AND change.data IS NULL THEN
                        COALESCE(previous.paired_deletion, change.metadata::jsonb)
                    END,
                    CASE WHEN change.kind = 'tasks' AND change.data IS NOT NULL THEN
                        COALESCE(change.metadata::jsonb, previous.paired_receipt)
                    END
             FROM UNNEST($2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[])
                  WITH ORDINALITY AS change (kind, id, data, updated_at, metadata, position)
             LEFT JOIN records previous ON previous.user_id = $1
                AND previous.kind = change.kind AND previous.id = change.id
             ORDER BY change.position
             ON CONFLICT (user_id, kind, id) DO UPDATE
             SET data = EXCLUDED.data, seq = EXCLUDED.seq, updated_at = EXCLUDED.updated_at,
                 paired_deletion = EXCLUDED.paired_deletion, paired_receipt = EXCLUDED.paired_receipt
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
        .map_err(|error| DomainError::internal("database.records.write.failed", error))?;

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
        .map_err(|error| DomainError::internal("database.records.lock.failed", error))?;
        to_records(rows)
    }

    async fn generation(&mut self) -> DomainResult<i64> {
        sqlx::query_scalar("SELECT coalesce(max(seq), 0) FROM records WHERE user_id = $1")
            .bind(self.user)
            .fetch_one(&mut *self.transaction)
            .await
            .map_err(|error| DomainError::internal("database.records.generation.failed", error))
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
            .map_err(|error| DomainError::internal("database.records.page.failed", error))?;
        to_records(rows)
    }

    async fn paired_proof(&mut self, id: &str) -> DomainResult<Option<Value>> {
        sqlx::query_scalar("SELECT paired_deletion FROM records
            WHERE user_id = $1 AND kind = 'tasks' AND id = $2 AND data IS NULL AND paired_deletion IS NOT NULL")
            .bind(self.user).bind(id).fetch_optional(&mut *self.transaction).await
            .map_err(|error| DomainError::internal("database.paired_deletion.find.failed", error))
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
        .map_err(|error| DomainError::internal("database.paired_receipts.failed", error))?;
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
        .map_err(|error| DomainError::internal("database.records.pull.failed", error))?;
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
               AND list.id <> 'inbox' AND (list.group_id IS NOT NULL OR people.ids <> '{}')
             ORDER BY 2",
        )
        .bind(self.user)
        .fetch_all(&mut *self.transaction)
        .await
        .map_err(|error| DomainError::internal("database.shares.list.failed", error))?;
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
        .map_err(|error| DomainError::internal("database.shares.records.failed", error))?;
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
        .map_err(|error| DomainError::internal("database.shares.departed.failed", error))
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
            "WITH shared AS NOT MATERIALIZED (
               SELECT record.kind, record.id, record.data, record.seq, record.updated_at
               FROM list_members member
               JOIN records record ON record.user_id = member.owner_id
                AND record.list_id = member.list_id
               WHERE member.user_id = $1 AND member.accepted_at IS NOT NULL AND member.list_id <> 'inbox'
                 AND NOT EXISTS (SELECT 1 FROM records own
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
               SELECT false AS shared, kind, id, data, seq, updated_at FROM records own
               WHERE user_id = $1 AND seq > $2
                 AND (data IS NOT NULL OR NOT EXISTS (
                   SELECT 1 FROM shared WHERE shared.kind = own.kind AND shared.id = own.id))
               UNION ALL
               SELECT true, kind, id, data, seq, updated_at FROM shared WHERE seq > $2
               UNION ALL
               SELECT false, kind, id, NULL, seq, 0 FROM record_exits gone
               WHERE user_id = $1 AND seq > $2
                 AND NOT EXISTS (SELECT 1 FROM shared
                                 WHERE shared.kind = gone.kind AND shared.id = gone.id)
                 AND NOT EXISTS (SELECT 1 FROM records own
                                 WHERE own.user_id = $1 AND own.kind = gone.kind
                                   AND own.id = gone.id AND own.data IS NOT NULL)
             ), page AS (
               SELECT * FROM pulled WHERE NOT (seq = ANY($3::bigint[])) ORDER BY seq LIMIT $4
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
        .map_err(|error| DomainError::internal("database.records.pull.failed", error))?;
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
            .map_err(|error| DomainError::internal("database.records.commit.failed", error))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::repositories::registered::register;
    use serde_json::json;
    use sqlx::PgPool;
    use taskies_core::{Change, Reason, SyncService};

    use super::*;

    /// Migrates the throwaway database (again, harmlessly) and registers an account to own the
    /// records. The first account of a database is its administrator.
    async fn setup(pool: &PgPool, username: &str) -> Uuid {
        register(pool, username).await.1.user.id.as_uuid()
    }

    fn label(id: &str, name: &str, updated_at: i64, base: Option<i64>) -> Change {
        Change {
            source_list: None,
            kind: "labels".to_owned(),
            id: id.to_owned(),
            data: Some(json!({ "id": id, "name": name, "createdAt": 1, "updatedAt": updated_at })),
            updated_at,
            base,
        }
    }

    /// Two devices push the same new record at once: the per-user lock serializes them, so one
    /// write lands and the other is judged against it (a tie keeps the stored copy).
    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn concurrent_pushes_of_one_record_keep_one_winner(pool: PgPool) {
        let user = setup(&pool, "alice").await;
        let service = Arc::new(SyncService::new(Arc::new(SqlxRecordRepository::new(
            pool.clone(),
        ))));
        let pushes = (0..8).map(|device| {
            let service = Arc::clone(&service);
            tokio::spawn(async move {
                service
                    .sync(
                        user,
                        0,
                        vec![label("l1", &format!("Device-{device}"), 10, None)],
                    )
                    .await
                    .expect("synced")
            })
        });
        let mut accepted = 0;
        let mut conflicts = 0;
        for push in pushes {
            let synced = push.await.expect("joined");
            accepted += synced.accepted.len();
            conflicts += synced
                .rejected
                .iter()
                .filter(|rejected| rejected.reason == Reason::Conflict)
                .count();
        }
        assert_eq!((accepted, conflicts), (1, 7));
        let status = service.status(user).await.expect("status");
        assert_eq!(status.counts.get(&Kind::Labels), Some(&1));
    }

    /// Concurrent pushes of different records each get their own `seq`, and a device that pulls
    /// afterwards sees every one of them exactly once.
    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn concurrent_pushes_never_lose_or_repeat_records(pool: PgPool) {
        let user = setup(&pool, "alice").await;
        let service = Arc::new(SyncService::new(Arc::new(SqlxRecordRepository::new(
            pool.clone(),
        ))));
        let pushes = (0..6).map(|device| {
            let service = Arc::clone(&service);
            tokio::spawn(async move {
                let changes = (0..20)
                    .map(|index| label(&format!("d{device}-{index}"), "x", 10, None))
                    .collect();
                service.sync(user, 0, changes).await.expect("synced")
            })
        });
        let mut seqs = Vec::new();
        for push in pushes {
            let synced = push.await.expect("joined");
            assert!(synced.rejected.is_empty());
            seqs.extend(synced.accepted.iter().map(|accepted| accepted.seq));
        }
        seqs.sort_unstable();
        seqs.dedup();
        assert_eq!(seqs.len(), 120);
        let pulled = service.sync(user, 0, Vec::new()).await.expect("pulled");
        let mut ids: Vec<&str> = pulled
            .pull
            .iter()
            .map(|record| record.id.as_str())
            .collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), 120);
        assert_eq!(pulled.cursor, *seqs.last().expect("seq"));
    }

    /// Text Postgres cannot store is rejected per change, before it reaches the database, so
    /// the rest of the push still applies.
    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn nul_characters_are_rejected_not_failed(pool: PgPool) {
        let user = setup(&pool, "alice").await;
        let service = SyncService::new(Arc::new(SqlxRecordRepository::new(pool.clone())));
        let mut nul = label("l1", "Home", 10, None);
        nul.data =
            Some(json!({ "id": "l1", "name": "Ho\u{0}me", "createdAt": 1, "updatedAt": 10 }));
        let mut nul_id = label("l\u{0}2", "Home", 10, None);
        nul_id.data = None;
        let synced = service
            .sync(user, 0, vec![nul, nul_id, label("l3", "Work", 10, None)])
            .await
            .expect("synced");
        assert_eq!(synced.accepted.len(), 1);
        assert_eq!(synced.accepted[0].id, "l3");
        assert_eq!(synced.rejected.len(), 2);
        assert!(
            synced
                .rejected
                .iter()
                .all(|rejected| rejected.reason == Reason::Invalid)
        );
        // Other escapes round-trip through jsonb unchanged (a setting: label names are one word).
        let tricky = "Tab\t \"quote\" \\ \u{1} \u{2028} 🎉";
        let mut odd = label("s4", tricky, 10, None);
        odd.kind = "settings".to_owned();
        odd.data = Some(json!({ "id": "s4", "name": tricky }));
        service.sync(user, 0, vec![odd]).await.expect("synced");
        let found = SqlxRecordRepository::new(pool)
            .find(user, Kind::Settings, "s4")
            .await
            .expect("found")
            .expect("stored");
        assert_eq!(found.data.expect("data")["name"], tricky);
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn pushes_pulls_and_resolves_conflicts(pool: PgPool) {
        let user = setup(&pool, "alice").await;
        let service = SyncService::new(Arc::new(SqlxRecordRepository::new(pool.clone())));

        let first = service
            .sync(
                user,
                0,
                vec![label("l1", "Home", 10, None), label("l2", "Work", 10, None)],
            )
            .await
            .expect("pushed");
        assert_eq!(first.accepted.len(), 2);
        assert!(first.accepted[0].seq < first.accepted[1].seq);
        assert!(first.pull.is_empty());
        let l1 = first.accepted[0].seq;

        // Another device with a stale base and an older change loses.
        let stale = service
            .sync(user, 0, vec![label("l1", "Old", 5, None)])
            .await
            .expect("synced");
        assert_eq!(stale.rejected[0].reason, Reason::Conflict);
        assert_eq!(
            stale.rejected[0].current.as_ref().map(|record| record.seq),
            Some(l1)
        );
        assert_eq!(stale.pull.len(), 2);

        // A matching base wins and gets a new seq; a deletion stays as a tombstone.
        let mut delete = label("l2", "", 20, Some(first.accepted[1].seq));
        delete.data = None;
        let edit = service
            .sync(
                user,
                first.cursor,
                vec![label("l1", "House", 1, Some(l1)), delete],
            )
            .await
            .expect("synced");
        assert_eq!(edit.accepted.len(), 2);
        assert!(edit.accepted[0].seq > first.cursor);

        let pulled = service
            .sync(user, first.cursor, Vec::new())
            .await
            .expect("pulled");
        assert_eq!(pulled.pull.len(), 2);
        assert_eq!(pulled.pull[1].data, None);
        assert_eq!(pulled.cursor, edit.cursor);

        let status = service.status(user).await.expect("status");
        assert_eq!(status.seq, edit.cursor);
        assert_eq!(status.counts.get(&Kind::Labels), Some(&1));
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn scopes_records_to_their_user_and_clears_them(pool: PgPool) {
        let alice = setup(&pool, "alice").await;
        let bob = setup(&pool, "bob").await;
        let service = SyncService::new(Arc::new(SqlxRecordRepository::new(pool.clone())));

        service
            .sync(alice, 0, vec![label("l1", "Home", 10, None)])
            .await
            .expect("pushed");
        // The same id belongs to each user separately.
        let other = service
            .sync(bob, 0, vec![label("l1", "Bob's", 1, None)])
            .await
            .expect("pushed");
        assert_eq!(other.accepted.len(), 1);
        assert!(other.pull.is_empty());

        assert_eq!(service.clear(alice, true).await.expect("cleared"), 1);
        assert_eq!(service.status(alice).await.expect("status").seq, 0);
        assert_eq!(service.status(bob).await.expect("status").counts.len(), 1);
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn pages_long_pulls(pool: PgPool) {
        let user = setup(&pool, "alice").await;
        let service = SyncService::new(Arc::new(SqlxRecordRepository::new(pool.clone())));
        for batch in 0..3 {
            let push = (0..500)
                .map(|index| label(&format!("l{batch}-{index}"), "x", 1, None))
                .collect();
            service.sync(user, 0, push).await.expect("pushed");
        }
        let first = service.sync(user, 0, Vec::new()).await.expect("page");
        assert!(first.more);
        assert_eq!(first.pull.len(), 1000);
        assert_eq!(first.cursor, first.pull[999].seq);
        let second = service
            .sync(user, first.cursor, Vec::new())
            .await
            .expect("page");
        assert!(!second.more);
        assert_eq!(second.pull.len(), 500);
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn deleting_the_account_deletes_its_records(pool: PgPool) {
        let (auth, root) = register(&pool, "root").await;
        let (_, alice) = register(&pool, "alice").await;
        let service = SyncService::new(Arc::new(SqlxRecordRepository::new(pool.clone())));
        service
            .sync(
                alice.user.id.as_uuid(),
                0,
                vec![label("l1", "Home", 10, None)],
            )
            .await
            .expect("pushed");
        let administrator = auth
            .service()
            .verify(root.token.expose())
            .await
            .expect("signed in");
        auth.admin()
            .delete(&administrator, alice.user.id)
            .await
            .expect("deleted");
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM records")
            .fetch_one(&pool)
            .await
            .expect("counted");
        assert_eq!(left, 0);
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn finds_records_and_lists_live_attachment_ids(pool: PgPool) {
        let user = setup(&pool, "alice").await;
        let other = setup(&pool, "bob").await;
        let records = Arc::new(SqlxRecordRepository::new(pool.clone()));
        let sync = SyncService::new(records.clone());
        let attachment = |id: &str| Change {
            source_list: None,
            kind: "attachments".to_owned(),
            id: id.to_owned(),
            data: Some(json!({
                "id": id, "taskId": "t1", "name": "a.png", "mimeType": "image/png", "size": 3,
                "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "createdAt": 1, "updatedAt": 1
            })),
            updated_at: 1,
            base: None,
        };
        let deletion = Change {
            data: None,
            updated_at: 2,
            ..attachment("a2")
        };
        sync.write(user, vec![attachment("a1"), attachment("a2")])
            .await
            .expect("stored");
        sync.write(user, vec![deletion]).await.expect("deleted");
        sync.write(other, vec![attachment("b1")])
            .await
            .expect("stored");

        let found = records
            .find(user, Kind::Attachments, "a1")
            .await
            .expect("read")
            .expect("found");
        assert_eq!(found.data.expect("live")["name"], "a.png");
        let tombstone = records
            .find(user, Kind::Attachments, "a2")
            .await
            .expect("read")
            .expect("found");
        assert!(tombstone.data.is_none());
        assert!(
            records
                .find(user, Kind::Attachments, "b1")
                .await
                .expect("read")
                .is_none()
        );
        assert_eq!(
            records.ids(user, Kind::Attachments).await.expect("ids"),
            vec!["a1".to_owned()]
        );
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn stores_encrypted_records(pool: PgPool) {
        use taskies_core::testing::e2ee::{FixedVault, envelope, kid};

        let user = setup(&pool, "alice").await;
        let records = Arc::new(SqlxRecordRepository::new(pool.clone()));
        let vault = Arc::new(FixedVault::default());
        vault.set(Some(kid()));
        let sync = SyncService::new(records.clone()).vaults(vault);
        let change = |kind: &str, id: &str, data: Value| Change {
            source_list: None,
            kind: kind.to_owned(),
            id: id.to_owned(),
            data: Some(data),
            updated_at: 1,
            base: None,
        };
        let sealed = envelope("labels", "l1", &json!({ "id": "l1" }));
        let synced = sync
            .sync(
                user,
                0,
                vec![
                    change("labels", "l1", sealed.clone()),
                    label("l2", "Plain", 1, None),
                ],
            )
            .await
            .expect("synced");
        let accepted: Vec<_> = synced
            .accepted
            .iter()
            .map(|accepted| accepted.kind)
            .collect();
        assert_eq!(accepted, vec![Kind::Labels]);
        assert_eq!(synced.rejected.len(), 1);
        let stored = records
            .find(user, Kind::Labels, "l1")
            .await
            .expect("read")
            .expect("found");
        assert_eq!(stored.data, Some(sealed));
    }
}
