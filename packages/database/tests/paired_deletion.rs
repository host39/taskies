use std::sync::Arc;

use serde_json::json;
use sqlx::PgPool;
use taskies_core::SyncService;
use taskies_core::testing::e2ee::{FixedVault, kid};
use taskies_core::{Kind, RecordRepository, Write};
use taskies_database::SqlxRecordRepository;
use uuid::Uuid;

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn paired_task_tombstone_keeps_only_leaf_proof(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    sqlx::raw_sql("CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY)")
        .execute(&pool)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    let owner = Uuid::new_v4();
    sqlx::query("INSERT INTO auth.users VALUES ($1)")
        .bind(owner)
        .execute(&pool)
        .await?;
    let records = SqlxRecordRepository::new(pool.clone());
    let server = "https://plan.example.org";
    let remote = "01934567-89ab-7cde-8fab-123456789abc";
    let reference = json!({"app": "milestones", "server": server, "id": remote});
    let row = |id: &str, data| Write {
        kind: Kind::Tasks,
        id: id.into(),
        data,
        updated_at: 20,
    };

    let mut tx = records.begin(owner).await?;
    tx.write(&[
        row("leaf", Some(json!({"links": [reference], "notes": "private text"}))),
        row("parent", Some(json!({"links": [reference]}))),
        row("child", Some(json!({"links": [reference], "parentId": "parent"}))),
        row("tracked", Some(json!({"links": [reference, {"app": "habits", "server": "https://habits.example.org", "id": "streak"}]}))),
    ]).await?;
    tx.commit().await?;
    let mut tx = records.begin(owner).await?;
    // The child is written first, but source leaf eligibility uses the original batch snapshot.
    let versions = tx
        .write(&[
            row("child", None),
            row("parent", None),
            row("leaf", None),
            row("tracked", None),
            row("unseen", None),
        ])
        .await?;
    tx.commit().await?;

    let proof = records
        .paired_tombstone(owner, "leaf", server, remote)
        .await?
        .expect("leaf proof");
    assert_eq!(proof.seq, versions[2]);
    assert!(proof.data.is_none());
    assert!(
        records
            .paired_tombstone(owner, "leaf", "https://other.example.org", remote)
            .await?
            .is_none()
    );
    for id in ["parent", "child", "tracked", "unseen"] {
        assert!(
            records
                .paired_tombstone(owner, id, server, remote)
                .await?
                .is_none()
        );
    }
    let private = sqlx::query_scalar::<_, serde_json::Value>(
        "SELECT paired_deletion FROM records WHERE user_id = $1 AND kind = 'tasks' AND id = 'leaf'",
    )
    .bind(owner)
    .fetch_one(&pool)
    .await?;
    assert_eq!(private, json!({"links": [reference], "parentId": null}));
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
    assert!(records.snapshot(owner).await?.is_empty());

    let mut tx = records.begin(owner).await?;
    tx.write(&[row("leaf", None)]).await?;
    tx.commit().await?;
    assert!(
        records
            .paired_tombstone(owner, "leaf", server, remote)
            .await?
            .is_some()
    );
    let mut tx = records.begin(owner).await?;
    tx.write(&[row("leaf", Some(json!({"links": [reference]})))])
        .await?;
    tx.commit().await?;
    assert!(
        records
            .paired_tombstone(owner, "leaf", server, remote)
            .await?
            .is_none()
    );
    let mut tx = records.begin(owner).await?;
    tx.write(&[
        row("another_parent", Some(json!({"links": [reference]}))),
        row(
            "another_child",
            Some(json!({"links": [reference], "parentId": "another_parent"})),
        ),
    ])
    .await?;
    tx.commit().await?;
    let mut tx = records.begin(owner).await?;
    tx.write(&[row("another_child", None)]).await?;
    tx.commit().await?;
    assert!(
        records
            .paired_tombstone(owner, "another_child", server, remote)
            .await?
            .is_some()
    );
    let mut tx = records.begin(owner).await?;
    tx.write(&[row("another_parent", None)]).await?;
    tx.commit().await?;
    assert!(
        records
            .paired_tombstone(owner, "another_child", server, remote)
            .await?
            .is_none()
    );
    let vault = Arc::new(FixedVault::default());
    vault.set(Some(kid()));
    let service = SyncService::new(Arc::new(records)).vaults(vault);
    service.sync(owner, 0, Vec::new()).await?;
    let (deleted, proofs): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE data IS NULL), count(paired_deletion)
         FROM records WHERE user_id = $1",
    )
    .bind(owner)
    .fetch_one(&pool)
    .await?;
    assert!(deleted > 0);
    assert_eq!(proofs, 0);
    Ok(())
}
