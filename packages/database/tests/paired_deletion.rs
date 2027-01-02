#[path = "support/registered.rs"]
mod registered;
mod support;

use std::sync::Arc;

use rsauth::vault::{
    Current, Identity, KeyRing, Keys, OsRandom, RecoveryKey, State, Trust, new_id,
};
use rsauth::{AuthError, JobVault, NewVault, PublicKeyInput, RsAuth, SharingInput, SlotInput};
use serde_json::{Value, json};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use std::collections::HashMap;
use taskies_core::domains::sync::repositories::{
    CheckedVault, JobRecords, OpenAccount, RetiredKey, VaultJob, Vaults,
};
use taskies_core::domains::sync::services::{
    OccurrenceAction, OccurrenceEdit, PairedDeletionTarget, PairedTimeTarget,
};
use taskies_core::testing::e2ee::{FixedVault, envelope, kid, status};
use taskies_core::testing::sharing::GroupLookup;
use taskies_core::{
    Change, DomainError, DomainResult, Kind, RecordRepository, SyncService, Synced,
};
use taskies_crypto::{VaultStatus, open, parse, seal, testing::keys};
use taskies_database::SqlxRecordRepository;
use taskies_database::repositories::groups::GroupKeys;
use uuid::Uuid;

const SERVER: &str = "https://plan.example.org";
const REMOTE: &str = "01934567-89ab-7cde-8fab-123456789abc";

async fn managed(
    pool: &PgPool,
) -> Result<(Uuid, Arc<SqlxRecordRepository>, SyncService), sqlx::Error> {
    let [owner] = support::accounts(pool).await;
    // These extra ownership fields let the transaction check the key and lock its server slot.
    sqlx::raw_sql(
        "ALTER TABLE auth.vaults ADD COLUMN kid text;
         CREATE TABLE auth.vault_slots (user_id uuid, kind text);
         INSERT INTO auth.vault_slots SELECT user_id, 'server' FROM auth.vaults",
    )
    .execute(pool)
    .await?;
    sqlx::query("UPDATE auth.vaults SET kid = $1 WHERE user_id = $2")
        .bind(kid())
        .bind(owner)
        .execute(pool)
        .await?;
    let records = Arc::new(SqlxRecordRepository::new(pool.clone()));
    let service = SyncService::new(records.clone()).vaults(Arc::new(ManagedKey {
        keys: keys(),
        pool: pool.clone(),
        history: false,
    }));
    Ok((owner, records, service))
}

fn change(kind: &str, id: &str, data: Value) -> Change {
    Change {
        source_list: None,
        kind: kind.into(),
        id: id.into(),
        base: None,
        updated_at: 20,
        data: Some(envelope(kind, id, &data)),
    }
}

fn task(id: &str, parent: Option<&str>) -> Change {
    let mut links = vec![json!({"app":"milestones","server":SERVER,"id":REMOTE})];
    if id == "tracked" {
        links.push(json!({"app":"habits","server":"https://habits.example.org","id":"streak"}));
    }
    change(
        "tasks",
        id,
        json!({
            "id":id,"projectId":"work","title":"Draft","notes":"private text",
            "parentId":parent,"links":links,"createdAt":20,"updatedAt":20
        }),
    )
}

fn seq(response: &Synced, id: &str) -> i64 {
    response
        .accepted
        .iter()
        .find(|row| row.id == id)
        .expect("accepted")
        .seq
}

fn delete(response: &Synced, id: &str) -> Change {
    Change {
        source_list: None,
        kind: "tasks".into(),
        id: id.into(),
        base: Some(seq(response, id)),
        updated_at: 30,
        data: None,
    }
}

fn target(id: &str) -> PairedDeletionTarget {
    PairedDeletionTarget {
        id: id.into(),
        server: SERVER.into(),
        remote_id: REMOTE.into(),
    }
}

struct ListKey(Arc<FixedVault>);

#[async_trait::async_trait]
impl GroupKeys for ListKey {
    async fn hold(
        &self,
        _connection: &mut PgConnection,
        owner: Uuid,
        groups: &[String],
    ) -> DomainResult<HashMap<String, VaultStatus>> {
        let mut keys = HashMap::new();
        for group in groups {
            if let Some(state) = self.0.group(owner, group).await? {
                keys.insert(group.clone(), state);
            }
        }
        Ok(keys)
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn private_list_deletion_proves_only_the_task_without_children(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (owner, _, _) = managed(&pool).await?;
    let single = PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*pool.connect_options()).clone())
        .await?;
    let group = taskies_crypto::list_group(&owner.to_string(), "work");
    let vault = Arc::new(FixedVault::managed_list(owner, &group, false));
    let records =
        SqlxRecordRepository::new(single).with_group_keys(Arc::new(ListKey(vault.clone())));
    let service = SyncService::new(Arc::new(records)).vaults(vault.clone());
    let change = |kind: Kind, id: &str, data: Value| Change {
        kind: kind.as_str().into(),
        id: id.into(),
        updated_at: 20,
        base: None,
        source_list: None,
        data: Some(vault.list_record(&group, kind, id, &data)),
    };
    let create = |id: &str, parent: Option<&str>| {
        change(
            Kind::Tasks,
            id,
            json!({
                "id": id, "projectId": "work", "title": id, "parentId": parent,
                "createdAt": 20, "updatedAt": 20,
                "links": [{"app": "milestones", "server": SERVER, "id": REMOTE}]
            }),
        )
    };
    let saved = service
        .sync(
            owner,
            0,
            vec![
                change(
                    Kind::Projects,
                    "work",
                    json!({"id": "work", "name": "Work", "createdAt": 20, "updatedAt": 20}),
                ),
                create("root", None),
                create("leaf", Some("root")),
                create("parent", None),
                create("mixed", None),
                task("unconverted", Some("mixed")),
            ],
        )
        .await?;
    assert_eq!(saved.accepted.len(), 6);
    let deleted = service
        .sync(
            owner,
            0,
            vec![
                delete(&saved, "leaf"),
                delete(&saved, "parent"),
                delete(&saved, "mixed"),
                task("child", Some("parent")),
            ],
        )
        .await?;
    assert_eq!(deleted.accepted.len(), 4);
    let leaf = service.paired_deletion_state(owner, target("leaf")).await?;
    assert_eq!(leaf.pull[0].seq, seq(&deleted, "leaf"));
    assert!(leaf.pull[0].data.is_none());
    let parent = service
        .paired_deletion_state(owner, target("parent"))
        .await?;
    assert!(parent.pull.is_empty());
    let mixed = service
        .paired_deletion_state(owner, target("mixed"))
        .await?;
    assert!(mixed.pull.is_empty());
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn paired_task_tombstone_keeps_only_leaf_proof(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (owner, records, service) = managed(&pool).await?;
    let saved = service
        .sync(
            owner,
            0,
            vec![
                task("leaf", None),
                task("parent", None),
                task("child", Some("parent")),
                task("tracked", None),
            ],
        )
        .await?;
    // Device batch order cannot turn the parent into a leaf.
    let mut unseen = delete(&saved, "leaf");
    unseen.id = "unseen".into();
    unseen.base = None;
    let deleted = service
        .sync(
            owner,
            0,
            vec![
                delete(&saved, "child"),
                delete(&saved, "parent"),
                delete(&saved, "leaf"),
                delete(&saved, "tracked"),
                unseen,
            ],
        )
        .await?;
    assert_eq!(deleted.accepted.len(), 5);
    let proof = service.paired_deletion_state(owner, target("leaf")).await?;
    assert_eq!(proof.pull.len(), 1);
    assert_eq!(proof.pull[0].seq, seq(&deleted, "leaf"));
    assert!(proof.pull[0].data.is_none());
    service.sync(owner, 0, vec![]).await?;
    assert_eq!(
        service.paired_deletion_state(owner, target("leaf")).await?,
        proof
    );
    let other = PairedDeletionTarget {
        server: "https://other.example.org".into(),
        ..target("leaf")
    };
    assert!(
        service
            .paired_deletion_state(owner, other)
            .await?
            .pull
            .is_empty()
    );
    for id in ["parent", "child", "tracked", "unseen"] {
        assert!(
            service
                .paired_deletion_state(owner, target(id))
                .await?
                .pull
                .is_empty()
        );
    }
    let private = sqlx::query_scalar::<_, Value>(
        "SELECT paired_deletion FROM records WHERE user_id = $1 AND kind = 'tasks' AND id = 'leaf'",
    )
    .bind(owner)
    .fetch_one(&pool)
    .await?;
    assert!(private["sealed"].is_string());
    for text in [SERVER, REMOTE, "private text", "parentId"] {
        assert!(!private.to_string().contains(text));
    }
    let description = taskies_database::operations::describe::SCHEMA_TABLES
        .iter()
        .find(|table| table.name == "records")
        .expect("records grant definition");
    assert!(
        description
            .omitted_columns
            .iter()
            .any(|column| column.name == "paired_deletion")
    );
    assert!(records.snapshot(owner, 0).await?.is_some());

    let retry = service
        .sync(owner, 0, vec![delete(&deleted, "leaf")])
        .await?;
    let replay = service.paired_deletion_state(owner, target("leaf")).await?;
    assert_eq!(replay.pull[0].seq, seq(&retry, "leaf"));
    let mut revived = task("leaf", None);
    revived.base = Some(seq(&retry, "leaf"));
    service.sync(owner, 0, vec![revived]).await?;
    let live = service.paired_deletion_state(owner, target("leaf")).await?;
    assert_eq!(live.pull[0].data, Some(json!({"id":"leaf"})));
    let count: i64 = sqlx::query_scalar(
        "SELECT count(paired_deletion) FROM records WHERE user_id=$1 AND id='leaf'",
    )
    .bind(owner)
    .fetch_one(&pool)
    .await?;
    assert_eq!(count, 0);
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn proof_of_a_deleted_child_expires_with_its_parent(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (owner, _, service) = managed(&pool).await?;
    let saved = service
        .sync(
            owner,
            0,
            vec![task("parent", None), task("child", Some("parent"))],
        )
        .await?;
    assert!(
        service
            .delete_paired_task(owner, target("parent"), seq(&saved, "parent"))
            .await
            .is_err()
    );
    let deleted = service
        .delete_paired_task(owner, target("child"), seq(&saved, "child"))
        .await?;
    let proof = service
        .paired_deletion_state(owner, target("child"))
        .await?;
    assert_eq!(proof.pull[0].seq, seq(&deleted, "child"));
    service
        .sync(owner, 0, vec![delete(&saved, "parent")])
        .await?;
    assert!(
        service
            .paired_deletion_state(owner, target("child"))
            .await?
            .pull
            .is_empty()
    );
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn managed_queries_filter_time_entries_and_failed_deletes_leave_no_changes(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (owner, records, service) = managed(&pool).await?;
    let entry = |id: &str, task_id: &str| {
        change(
            "timeEntries",
            id,
            json!({
                "id":id,"taskId":task_id,"startedAt":20,"endedAt":120,"pausedMs":12,
                "note":"Recorded","createdAt":20,"updatedAt":20
            }),
        )
    };
    let saved = service
        .sync(
            owner,
            0,
            vec![
                task("leaf", None),
                entry("first", "leaf"),
                entry("other", "elsewhere"),
            ],
        )
        .await?;
    let time = || PairedTimeTarget {
        id: "leaf".into(),
        server: SERVER.into(),
        remote_id: REMOTE.into(),
    };
    let snapshot = service.paired_time(owner, time()).await?;
    assert_eq!(snapshot.entries.len(), 1);
    assert_eq!(snapshot.entries[0].id, "first");
    let removed = service
        .sync(
            owner,
            0,
            vec![Change {
                kind: "timeEntries".into(),
                ..delete(&saved, "first")
            }],
        )
        .await?;
    let next = service.paired_time(owner, time()).await?;
    assert!(next.entries.is_empty());
    assert_eq!(next.generation, seq(&removed, "first"));

    let before = service.sync(owner, 0, vec![]).await?;
    let base = seq(&saved, "leaf");
    let wrong = PairedDeletionTarget {
        remote_id: "01934567-89ab-7cde-8fab-123456789ab1".into(),
        ..target("leaf")
    };
    assert!(matches!(
        service.delete_paired_task(owner,wrong,base).await,
        Err(DomainError::BusinessRule {rule_code,..}) if rule_code == "PAIRED_DELETE_UNAVAILABLE"
    ));
    assert_eq!(service.sync(owner, 0, vec![]).await?, before);
    // Force an actual database error during the write, after validating the exact link.
    sqlx::query(
        "ALTER TABLE records ADD CONSTRAINT keep_leaf CHECK (id <> 'leaf' OR data IS NOT NULL)",
    )
    .execute(&pool)
    .await?;
    assert!(matches!(
        service
            .delete_paired_task(owner, target("leaf"), base)
            .await,
        Err(DomainError::Internal { .. })
    ));
    assert_eq!(service.sync(owner, 0, vec![]).await?, before);
    sqlx::query("ALTER TABLE records DROP CONSTRAINT keep_leaf")
        .execute(&pool)
        .await?;

    // The previously opened key is no longer authorized once the server slot disappears.
    sqlx::query("DELETE FROM auth.vault_slots WHERE user_id = $1")
        .bind(owner)
        .execute(&pool)
        .await?;
    assert!(service.paired_time(owner, time()).await.is_err());
    assert!(
        service
            .delete_paired_task(owner, target("leaf"), base)
            .await
            .is_err()
    );
    assert_eq!(service.sync(owner, 0, vec![]).await?, before);
    assert_eq!(records.status(owner).await?.seq, before.cursor);
    Ok(())
}

struct JobChecker(RsAuth);

#[async_trait::async_trait]
impl GroupKeys for JobChecker {
    async fn hold(
        &self,
        _: &mut PgConnection,
        _: Uuid,
        _: &[String],
    ) -> DomainResult<HashMap<String, VaultStatus>> {
        Ok(HashMap::new())
    }

    async fn check_job(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        job: &JobVault,
    ) -> DomainResult<Option<CheckedVault>> {
        match self.0.check_job_on(tx, job).await {
            Ok((status, retired)) => {
                assert!(retired.is_empty());
                Ok(Some(CheckedVault {
                    status,
                    retired: Vec::new(),
                }))
            }
            Err(AuthError::Unauthorized | AuthError::VaultConflict) => Ok(None),
            Err(error) => Err(DomainError::internal("test.vault.check.failed", error)),
        }
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn managed_vault_and_account_stay_locked_until_the_paired_edit_commits(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let single = PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*pool.connect_options()).clone())
        .await?;
    let (auth, signed) = registered::register(&single, "owner").await;
    let principal = auth.service().verify(signed.token.expose()).await?;
    let owner = principal.user_id.as_uuid();
    sqlx::query("DELETE FROM auth.vaults WHERE user_id = $1")
        .bind(owner)
        .execute(&pool)
        .await?;
    let identity = Identity::generate(&mut OsRandom, &owner.to_string())?;
    let new = keys().create(
        &mut OsRandom,
        &identity,
        vec![],
        Some(auth.vault().server_key()),
        1,
    )?;
    let sharing = new.sharing;
    let input = NewVault::new(
        new.scheme,
        new.kid,
        new.verifier,
        new.seal,
        new.slots
            .into_iter()
            .map(|slot| SlotInput::server(slot.id))
            .collect(),
        SharingInput::new(
            sharing.revision,
            sharing.proof.to_string(),
            sharing.kid,
            PublicKeyInput {
                scheme: sharing.public_key.scheme,
                signing: sharing.public_key.signing,
                encryption: sharing.public_key.encryption,
                vouch: sharing.public_key.vouch,
            },
            sharing.sealed,
            sharing.trust,
        ),
    )
    .server_key(new.server_key.expect("server key"));
    auth.vault().create(&principal, input).await?;
    let records =
        SqlxRecordRepository::new(single).with_group_keys(Arc::new(JobChecker(auth.clone())));
    let writers = [
        "SELECT id FROM auth.users WHERE id = $1 FOR UPDATE NOWAIT",
        "SELECT user_id FROM auth.vaults WHERE user_id = $1 FOR UPDATE NOWAIT",
    ];
    auth.vault()
        .open_for_job(owner.into(), "test paired job", async |job| {
            let ((tx, _), checked) = records
                .begin_vault_job(owner, &[], false, job)
                .await?
                .expect("current job");
            assert_eq!(checked.status.kid.as_str(), kid());
            for sql in writers {
                let Err(sqlx::Error::Database(error)) =
                    sqlx::query(sql).bind(owner).fetch_one(&pool).await
                else {
                    panic!("a second connection must wait for the account operation");
                };
                assert_eq!(error.code().as_deref(), Some("55P03"));
            }
            tx.commit().await?;
            for sql in writers {
                sqlx::query(sql).bind(owner).fetch_one(&pool).await?;
            }
            sqlx::query("UPDATE auth.users SET disabled_at = now() WHERE id = $1")
                .bind(owner)
                .execute(&pool)
                .await?;
            assert!(
                records
                    .begin_vault_job(owner, &[], false, job)
                    .await?
                    .is_none()
            );
            sqlx::query("UPDATE auth.users SET disabled_at = NULL WHERE id = $1")
                .bind(owner)
                .execute(&pool)
                .await?;
            sqlx::query("UPDATE auth.vaults SET epoch = epoch + 1 WHERE user_id = $1")
                .bind(owner)
                .execute(&pool)
                .await?;
            assert!(
                records
                    .begin_vault_job(owner, &[], false, job)
                    .await?
                    .is_none()
            );
            Ok::<(), Box<dyn std::error::Error>>(())
        })
        .await?;
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn retained_occurrence_receipts_are_private_and_bound_to_the_live_task(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (owner, _, service) = managed(&pool).await?;
    let mut data = json!({
        "id":"run","projectId":"training","title":"Run","createdAt":20,"updatedAt":20,
        "due":{"date":"2026-12-20","time":null},
        "recurrence":{"rule":"FREQ=DAILY","fromCompletion":false},
        "links":[{"app":"milestones","server":SERVER,"id":REMOTE}]
    });
    let seed = service
        .sync(owner, 0, vec![change("tasks", "run", data.clone())])
        .await?;
    let id = Uuid::new_v4();
    let rolled = service
        .change_occurrence(
            owner,
            "run",
            OccurrenceEdit {
                id,
                base: seq(&seed, "run"),
                action: OccurrenceAction::Complete("2026-12-20T08:30:00".into()),
            },
        )
        .await?;
    let query =
        "SELECT paired_receipt FROM records WHERE user_id = $1 AND kind = 'tasks' AND id = 'run'";
    let sealed: Value = sqlx::query_scalar(query)
        .bind(owner)
        .fetch_one(&pool)
        .await?;
    assert!(sealed["sealed"].is_string());
    assert!(!sealed.to_string().contains(&id.to_string()));
    assert!(
        taskies_database::operations::describe::SCHEMA_TABLES
            .iter()
            .any(|table| table.name == "records"
                && table
                    .omitted_columns
                    .iter()
                    .any(|column| column.name == "paired_receipt"))
    );
    data["due"]["date"] = json!("2026-12-21");
    data["notes"] = json!("Bring water");
    data["occurrenceReceipt"] = json!({"summary":{"id":"not server-owned"}});
    let device = Change {
        base: Some(rolled.seq),
        ..change("tasks", "run", data)
    };
    let updated = service.sync(owner, 0, vec![device]).await?;
    let current = service.occurrence(owner, "run").await?;
    assert_eq!(current.summary.expect("server-owned receipt").id, id);
    assert_eq!(current.seq, seq(&updated, "run"));
    assert_eq!(
        sqlx::query_scalar::<_, Value>(query)
            .bind(owner)
            .fetch_one(&pool)
            .await?,
        sealed
    );

    // Replacing a receipt by a different kind's valid envelope must fail closed.
    sqlx::query("UPDATE records SET paired_receipt = data WHERE user_id = $1 AND id = 'run'")
        .bind(owner)
        .execute(&pool)
        .await?;
    assert!(matches!(service.occurrence(owner,"run").await,
        Err(DomainError::BusinessRule {rule_code,..}) if rule_code == "OCCURRENCE_UNAVAILABLE"));
    let deleted = service
        .sync(owner, 0, vec![delete(&updated, "run")])
        .await?;
    assert_eq!(deleted.accepted.len(), 1);
    let removed: Option<Value> = sqlx::query_scalar(query)
        .bind(owner)
        .fetch_one(&pool)
        .await?;
    assert!(removed.is_none());
    Ok(())
}

struct ManagedKey {
    keys: Keys,
    pool: PgPool,
    history: bool,
}

#[async_trait::async_trait]
impl Vaults for ManagedKey {
    async fn with_milestones(
        &self,
        user: Uuid,
        _groups: &[String],
        records: JobRecords<'_>,
        job: VaultJob<'_>,
    ) -> DomainResult<()> {
        let failed = |error| DomainError::internal("test.vault.fixture", error);
        let enabled: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM auth.vault_slots WHERE user_id = $1 AND kind = 'server')",
        )
        .bind(user)
        .fetch_one(&self.pool)
        .await
        .map_err(failed)?;
        if !enabled {
            return Ok(());
        }
        let retired = if self.history {
            sqlx::query_as(
                "SELECT kid, epoch, next_kid, seal, wrap FROM auth.vault_retired_keys
                WHERE user_id = $1 ORDER BY epoch",
            )
            .bind(user)
            .fetch_all(&self.pool)
            .await
            .map_err(failed)?
        } else {
            Vec::new()
        };
        let transaction = if records.shared {
            records
                .repository
                .begin_shared(user, records.groups)
                .await?
        } else {
            records.repository.begin_job(user, records.groups).await?
        };
        job(
            OpenAccount {
                keys: self.keys.clone(),
                ring: KeyRing::new(),
                trust: Trust::new(),
                retired: retired
                    .into_iter()
                    .map(|(kid, epoch, next_kid, seal, wrap)| RetiredKey {
                        kid,
                        epoch,
                        next_kid,
                        seal,
                        wrap,
                    })
                    .collect(),
                status: status(&self.keys.kid().to_string()),
            },
            transaction,
        )
        .await
    }

    async fn status(&self, _user: Uuid) -> DomainResult<Option<VaultStatus>> {
        Ok(Some(status(&self.keys.kid().to_string())))
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn managed_rotation_retains_verified_occurrence_and_deletion_history(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (owner, records, service) = managed(&pool).await?;
    let data = json!({
        "id":"run","projectId":"training","title":"Run","createdAt":20,"updatedAt":20,
        "due":{"date":"2026-12-20","time":null},
        "recurrence":{"rule":"FREQ=DAILY","fromCompletion":false},
        "links":[{"app":"milestones","server":SERVER,"id":REMOTE}]
    });
    let seed = service
        .sync(
            owner,
            0,
            vec![change("tasks", "run", data), task("leaf", None)],
        )
        .await?;
    let id = Uuid::new_v4();
    let complete = || OccurrenceEdit {
        id,
        base: seq(&seed, "run"),
        action: OccurrenceAction::Complete("2026-12-20T08:30:00".into()),
    };
    let rolled = service.change_occurrence(owner, "run", complete()).await?;
    let deleted = service
        .delete_paired_task(owner, target("leaf"), seq(&seed, "leaf"))
        .await?;

    let old = keys();
    let next = Keys::generate(&mut OsRandom);
    let identity = Identity::generate(&mut OsRandom, &owner.to_string())?;
    let recovery_slot = |keys: &Keys| {
        let recovery = RecoveryKey::generate(&mut OsRandom);
        let slot = new_id(&mut OsRandom);
        keys.recovery(&mut OsRandom, &slot, "Recovery key", &recovery)
    };
    let header = old
        .create(
            &mut OsRandom,
            &identity,
            vec![recovery_slot(&old)?],
            None,
            1,
        )?
        .header();
    let (rotation, _) = next.rotate(
        &mut OsRandom,
        Current {
            keys: &old,
            header: &header,
            seen: Some(1),
        },
        vec![recovery_slot(&next)?],
        State {
            identity: &identity,
            trust: &Trust::new(),
            revision: 0,
        },
        &KeyRing::new(),
        None,
    )?;
    sqlx::query(
        "CREATE TABLE auth.vault_retired_keys (
            retired_at timestamptz NOT NULL, epoch bigint NOT NULL,
            user_id uuid NOT NULL, kid text NOT NULL,
            seal text, next_kid text, wrap text, PRIMARY KEY (user_id, kid)
        )",
    )
    .execute(&pool)
    .await?;
    sqlx::query("UPDATE auth.vaults SET kid = $1 WHERE user_id = $2")
        .bind(next.kid().to_string())
        .bind(owner)
        .execute(&pool)
        .await?;
    let service = SyncService::new(records).vaults(Arc::new(ManagedKey {
        keys: next.clone(),
        pool: pool.clone(),
        history: true,
    }));
    let pulled = service.sync(owner, 0, vec![]).await?;
    let row = pulled.pull.iter().find(|row| row.id == "run").expect("run");
    let mut current = open(
        &old,
        "tasks",
        "run",
        &parse(row.data.as_ref().expect("task"))?,
    )?;
    current
        .as_object_mut()
        .expect("task")
        .remove("occurrenceReceipt");
    current["notes"] = json!("Bring water");
    let updated_at = row.updated_at + 1;
    current["updatedAt"] = json!(updated_at);
    let updated = service
        .sync(
            owner,
            0,
            vec![Change {
                source_list: None,
                kind: "tasks".into(),
                id: "run".into(),
                base: Some(rolled.seq),
                updated_at,
                data: Some(json!(seal(&next, &mut OsRandom, "tasks", "run", &current)?)),
            }],
        )
        .await?;
    let latest = seq(&updated, "run");
    let before = service.sync(owner, 0, vec![]).await?;
    let undo = || OccurrenceEdit {
        id: Uuid::new_v4(),
        base: latest,
        action: OccurrenceAction::Undo(id),
    };
    let insert = "INSERT INTO auth.vault_retired_keys
        (retired_at, epoch, user_id, kid, seal, next_kid, wrap)
        VALUES (now(), $1, $2, $3, $4, $5, $6)
        ON CONFLICT (user_id, kid) DO UPDATE SET seal = EXCLUDED.seal";
    for history in [
        None,
        Some(rotation.seal.as_str()),
        Some(rotation.retired_seal.as_str()),
    ] {
        if let Some(seal) = history {
            sqlx::query(insert)
                .bind(header.epoch)
                .bind(owner)
                .bind(&header.kid)
                .bind(seal)
                .bind(&rotation.kid)
                .bind(&rotation.retired_wrap)
                .execute(&pool)
                .await?;
        }
        if history == Some(rotation.retired_seal.as_str()) {
            break;
        }
        assert!(matches!(
            service.change_occurrence(owner, "run", undo()).await,
            Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "OCCURRENCE_UNAVAILABLE"
        ));
        assert!(matches!(
            service.paired_deletion_state(owner, target("leaf")).await,
            Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_DELETE_UNAVAILABLE"
        ));
        assert_eq!(service.sync(owner, 0, vec![]).await?, before);
    }

    sqlx::query("DELETE FROM auth.vault_slots WHERE user_id = $1")
        .bind(owner)
        .execute(&pool)
        .await?;
    assert!(service.occurrence(owner, "run").await.is_err());
    assert!(
        service
            .paired_deletion_state(owner, target("leaf"))
            .await
            .is_err()
    );
    sqlx::query("INSERT INTO auth.vault_slots (user_id, kind) VALUES ($1, 'server')")
        .bind(owner)
        .execute(&pool)
        .await?;

    let proof = service.paired_deletion_state(owner, target("leaf")).await?;
    assert_eq!(proof.pull.len(), 1);
    assert_eq!(proof.pull[0].seq, seq(&deleted, "leaf"));
    assert!(proof.pull[0].data.is_none());
    let receipt = service.occurrence(owner, "run").await?;
    assert_eq!(receipt.seq, latest);
    assert_eq!(receipt.summary.expect("retained receipt").id, id);
    let retry = service.change_occurrence(owner, "run", complete()).await?;
    assert_eq!(retry.seq, latest);
    assert_eq!(retry.summary.expect("retained receipt").id, id);
    assert_eq!(service.sync(owner, 0, vec![]).await?, before);

    let undone = service.change_occurrence(owner, "run", undo()).await?;
    assert_eq!(undone.summary.expect("undo receipt").total, 0);
    let after = service.sync(owner, 0, vec![]).await?;
    let task = after.pull.iter().find(|row| row.id == "run").expect("run");
    let task = open(
        &next,
        "tasks",
        "run",
        &parse(task.data.as_ref().expect("task"))?,
    )?;
    assert_eq!(task["due"]["date"], "2026-12-20");
    assert_eq!(task["notes"], "Bring water");
    let metadata: Value = sqlx::query_scalar(
        "SELECT paired_receipt FROM records WHERE user_id = $1 AND kind = 'tasks' AND id = 'run'",
    )
    .bind(owner)
    .fetch_one(&pool)
    .await?;
    assert_eq!(parse(&metadata)?.kid, next.kid().to_string());
    Ok(())
}
