//! `sqlx` implementation of the core [`BackupRepository`]: `backup_settings` (one row per user)
//! and `backups` (one row per stored backup). Times cross the port as Unix milliseconds.

use std::collections::BTreeMap;

use async_trait::async_trait;
use serde_json::Value;
use taskies_core::{
    BackupRepository, DomainError, DomainResult, Settings, Snapshot, State, Trigger,
};
use uuid::Uuid;

use crate::types::DbPool;

/// Unix milliseconds of a `timestamptz` column.
macro_rules! millis {
    ($column:literal) => {
        concat!("(floor(extract(epoch FROM ", $column, ") * 1000))::bigint")
    };
}

#[derive(Clone, Debug)]
pub struct SqlxBackupRepository {
    pool: DbPool,
}

impl SqlxBackupRepository {
    pub fn new(pool: DbPool) -> Self {
        Self { pool }
    }
}

#[derive(sqlx::FromRow)]
struct SettingsRow {
    schedule: String,
    minute: i16,
    weekday: i16,
    zone: String,
    keep: i16,
}

impl TryFrom<SettingsRow> for Settings {
    type Error = DomainError;

    fn try_from(row: SettingsRow) -> Result<Self, Self::Error> {
        let invalid = |field: &str| {
            DomainError::internal("database.backups.settings.invalid", field.to_owned())
        };
        Ok(Self {
            schedule: row.schedule.parse().map_err(|_| invalid("schedule"))?,
            minute: u16::try_from(row.minute).map_err(|_| invalid("minute"))?,
            weekday: u8::try_from(row.weekday).map_err(|_| invalid("weekday"))?,
            zone: row.zone,
            keep: u16::try_from(row.keep).map_err(|_| invalid("keep"))?,
        })
    }
}

#[derive(sqlx::FromRow)]
struct StateRow {
    #[sqlx(flatten)]
    settings: SettingsRow,
    next_at: Option<i64>,
    failed_at: Option<i64>,
    error: Option<String>,
}

#[derive(sqlx::FromRow)]
struct DueRow {
    user_id: Uuid,
    #[sqlx(flatten)]
    settings: SettingsRow,
}

#[derive(sqlx::FromRow)]
struct SnapshotRow {
    id: Uuid,
    created_at: i64,
    size: i64,
    counts: Value,
    kid: Option<String>,
    trigger: String,
}

impl TryFrom<SnapshotRow> for Snapshot {
    type Error = DomainError;

    fn try_from(row: SnapshotRow) -> Result<Self, Self::Error> {
        let counts: BTreeMap<String, u64> = serde_json::from_value(row.counts)
            .map_err(|error| DomainError::internal("database.backups.counts.invalid", error))?;
        Ok(Self {
            id: row.id,
            created_at: row.created_at,
            size: u64::try_from(row.size).unwrap_or(0),
            counts,
            kid: row.kid,
            trigger: row.trigger.parse::<Trigger>().map_err(|trigger| {
                DomainError::internal("database.backups.trigger.unknown", trigger)
            })?,
        })
    }
}

fn small(value: impl TryInto<i16>) -> i16 {
    value.try_into().unwrap_or(i16::MAX)
}

#[async_trait]
impl BackupRepository for SqlxBackupRepository {
    async fn state(&self, user: Uuid) -> DomainResult<Option<State>> {
        let row: Option<StateRow> = sqlx::query_as(concat!(
            "SELECT schedule, minute, weekday, zone, keep, error, ",
            millis!("next_at"),
            " AS next_at, ",
            millis!("failed_at"),
            " AS failed_at FROM backup_settings WHERE user_id = $1"
        ))
        .bind(user)
        .fetch_optional(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.backups.state.failed", error))?;
        row.map(|row| {
            Ok(State {
                settings: Settings::try_from(row.settings)?,
                next_at: row.next_at,
                failed_at: row.failed_at,
                error: row.error,
            })
        })
        .transpose()
    }

    async fn save(
        &self,
        user: Uuid,
        settings: &Settings,
        next_at: Option<i64>,
    ) -> DomainResult<()> {
        sqlx::query(
            "INSERT INTO backup_settings \
             (user_id, schedule, minute, weekday, zone, keep, next_at) \
             VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000)) \
             ON CONFLICT (user_id) DO UPDATE SET schedule = EXCLUDED.schedule, \
             minute = EXCLUDED.minute, weekday = EXCLUDED.weekday, zone = EXCLUDED.zone, \
             keep = EXCLUDED.keep, next_at = EXCLUDED.next_at, updated_at = now()",
        )
        .bind(user)
        .bind(settings.schedule.as_str())
        .bind(small(settings.minute))
        .bind(small(settings.weekday))
        .bind(&settings.zone)
        .bind(small(settings.keep))
        .bind(next_at)
        .execute(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.backups.save.failed", error))?;
        Ok(())
    }

    async fn due(&self, now: i64, limit: usize) -> DomainResult<Vec<(Uuid, Settings)>> {
        let rows: Vec<DueRow> = sqlx::query_as(
            "SELECT user_id, schedule, minute, weekday, zone, keep FROM backup_settings \
             WHERE next_at <= to_timestamp($1::double precision / 1000) \
             ORDER BY next_at LIMIT $2",
        )
        .bind(now)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .fetch_all(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.backups.due.failed", error))?;
        rows.into_iter()
            .map(|row| Ok((row.user_id, Settings::try_from(row.settings)?)))
            .collect()
    }

    async fn finish(
        &self,
        user: Uuid,
        next_at: Option<i64>,
        failure: Option<(i64, String)>,
    ) -> DomainResult<()> {
        let (failed_at, error) = failure.unzip();
        sqlx::query(
            "UPDATE backup_settings SET next_at = to_timestamp($2::double precision / 1000), \
             failed_at = to_timestamp($3::double precision / 1000), error = $4 \
             WHERE user_id = $1",
        )
        .bind(user)
        .bind(next_at)
        .bind(failed_at)
        .bind(error)
        .execute(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.backups.finish.failed", error))?;
        Ok(())
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Snapshot>> {
        let rows: Vec<SnapshotRow> = sqlx::query_as(concat!(
            "SELECT id, size, counts, kid, trigger, ",
            millis!("created_at"),
            " AS created_at FROM backups WHERE user_id = $1 ORDER BY created_at DESC, id DESC"
        ))
        .bind(user)
        .fetch_all(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.backups.list.failed", error))?;
        rows.into_iter().map(Snapshot::try_from).collect()
    }

    async fn add(&self, user: Uuid, snapshot: &Snapshot) -> DomainResult<()> {
        let counts = serde_json::to_value(&snapshot.counts)
            .map_err(|error| DomainError::internal("database.backups.add.failed", error))?;
        sqlx::query(
            "INSERT INTO backups (id, user_id, created_at, size, counts, kid, trigger) \
             VALUES ($1, $2, to_timestamp($3::double precision / 1000), $4, $5, $6, $7)",
        )
        .bind(snapshot.id)
        .bind(user)
        .bind(snapshot.created_at)
        .bind(i64::try_from(snapshot.size).unwrap_or(i64::MAX))
        .bind(counts)
        .bind(&snapshot.kid)
        .bind(snapshot.trigger.as_str())
        .execute(&self.pool)
        .await
        .map_err(|error| DomainError::internal("database.backups.add.failed", error))?;
        Ok(())
    }

    async fn remove(&self, user: Uuid, id: Uuid) -> DomainResult<()> {
        sqlx::query("DELETE FROM backups WHERE user_id = $1 AND id = $2")
            .bind(user)
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|error| DomainError::internal("database.backups.remove.failed", error))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use rsauth::opaque::{Registration, generate_setup};
    use rsauth::{AuthConfig, ClientInfo, EncryptionConfig, RsAuth};
    use sqlx::PgPool;
    use taskies_core::Schedule;

    use super::*;

    /// Migrates the throwaway database and registers an account to own the backups.
    async fn setup(pool: &PgPool) -> Uuid {
        crate::operations::migrate::prepare(pool, true)
            .await
            .expect("migrated");
        let config = AuthConfig::builder()
            .public_url("https://tasks.example.com")
            .setup_token("a-long-enough-setup-token")
            .opaque_setup(generate_setup())
            .encryption(
                EncryptionConfig::new("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
                    .expect("valid key"),
            )
            .registration(rsauth::Signups::Open)
            .build()
            .expect("valid config");
        let auth = RsAuth::builder()
            .pool(pool.clone())
            .config(config)
            .build()
            .await
            .expect("built");
        let password = "correct horse battery";
        let opaque = auth.opaque().expect("password sign-in");
        let (registration, request) = Registration::start(password).expect("starts");
        let step = opaque
            .register_start("ada", &request)
            .await
            .expect("answered");
        let registered = registration
            .finish(password, &step.response)
            .expect("finishes");
        opaque
            .register_finish(
                step.token.expose(),
                "ada",
                Some("a-long-enough-setup-token"),
                &registered.upload,
                &ClientInfo::new(None, "test"),
            )
            .await
            .expect("registered")
            .user
            .id
            .as_uuid()
    }

    #[sqlx::test(migrations = false)]
    #[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
    async fn stores_settings_runs_and_snapshots(pool: PgPool) {
        let user = setup(&pool).await;
        let repository = SqlxBackupRepository::new(pool.clone());
        assert_eq!(repository.state(user).await.expect("state"), None);

        let settings = Settings {
            schedule: Schedule::Weekly,
            minute: 90,
            weekday: 6,
            zone: "Europe/Berlin".to_owned(),
            keep: 5,
        };
        repository
            .save(user, &settings, Some(1_000_123))
            .await
            .expect("save");
        let state = repository.state(user).await.expect("state").expect("saved");
        assert_eq!(state.settings, settings);
        assert_eq!(state.next_at, Some(1_000_123));
        assert_eq!(repository.due(1_000_122, 10).await.expect("due"), vec![]);
        assert_eq!(
            repository.due(1_000_123, 10).await.expect("due"),
            vec![(user, settings.clone())]
        );

        repository
            .finish(
                user,
                Some(2_000_000),
                Some((1_500_000, "Disk full".to_owned())),
            )
            .await
            .expect("finish");
        let state = repository.state(user).await.expect("state").expect("saved");
        assert_eq!(
            (state.next_at, state.failed_at, state.error.as_deref()),
            (Some(2_000_000), Some(1_500_000), Some("Disk full"))
        );
        repository.finish(user, None, None).await.expect("finish");
        let state = repository.state(user).await.expect("state").expect("saved");
        assert_eq!(
            (state.next_at, state.failed_at, state.error),
            (None, None, None)
        );

        let older = Snapshot {
            id: Uuid::from_u128(1),
            created_at: 1_000_000,
            size: 42,
            counts: BTreeMap::from([("tasks".to_owned(), 3)]),
            kid: Some("kid".to_owned()),
            trigger: Trigger::Scheduled,
        };
        let newer = Snapshot {
            id: Uuid::from_u128(2),
            created_at: 2_000_000,
            kid: None,
            trigger: Trigger::Restore,
            ..older.clone()
        };
        repository.add(user, &older).await.expect("add");
        repository.add(user, &newer).await.expect("add");
        assert_eq!(
            repository.list(user).await.expect("list"),
            vec![newer.clone(), older.clone()]
        );
        repository.remove(user, older.id).await.expect("remove");
        assert_eq!(repository.list(user).await.expect("list"), vec![newer]);

        // Deleting the account deletes its settings and backups.
        sqlx::query("DELETE FROM auth.users WHERE id = $1")
            .bind(user)
            .execute(&pool)
            .await
            .expect("delete user");
        assert!(repository.list(user).await.expect("list").is_empty());
        assert_eq!(repository.state(user).await.expect("state"), None);
    }
}
