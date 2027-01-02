//! Keep the scoped statement subscriber in its own test binary so other tests cannot affect it.

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::json;
use sqlx::PgPool;
use taskies_core::{Change, Kind, RecordRepository, SyncService, Write};
use taskies_database::SqlxRecordRepository;
use tracing::instrument::WithSubscriber;

fn task(id: &str, list: &str) -> Change {
    Change {
        source_list: None,
        kind: "tasks".to_owned(),
        id: id.to_owned(),
        data: Some(json!({
            "id": id, "projectId": list, "title": id, "createdAt": 1, "updatedAt": 1,
        })),
        updated_at: 1,
        base: None,
    }
}

#[derive(Clone, Default)]
struct Statements(Arc<AtomicUsize>);

impl tracing::Subscriber for Statements {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.target() == "sqlx::query"
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::Id {
        tracing::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::Id, _: &tracing::Id) {}
    fn enter(&self, _: &tracing::Id) {}
    fn exit(&self, _: &tracing::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        if self.enabled(event.metadata()) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn shared_push_statement_count_is_constant_for_one_and_fifty_edits(pool: PgPool) {
    let [owner, member] = support::accounts(&pool).await;
    let records = Arc::new(SqlxRecordRepository::new(pool.clone()));
    let mut transaction = records.begin(owner).await.expect("begin");
    transaction
        .write(&[Write {
            kind: Kind::Projects,
            id: "list".to_owned(),
            data: Some(json!({"id":"list", "name":"List", "createdAt":1, "updatedAt":1})),
            updated_at: 1,
        }])
        .await
        .expect("list");
    transaction.commit().await.expect("commit");
    sqlx::query(
        "INSERT INTO list_members (owner_id, user_id, list_id, role, invited_as, accepted_at)
                VALUES ($1, $2, 'list', 'editor', 'member', now())",
    )
    .bind(owner)
    .bind(member)
    .execute(&pool)
    .await
    .expect("membership");
    let sync = SyncService::new(records);
    let original = sync
        .sync(
            owner,
            0,
            (0..51)
                .map(|id| task(&format!("task-{id}"), "list"))
                .collect(),
        )
        .await
        .expect("seed tasks");
    assert_eq!(original.accepted.len(), 51);
    let mut edits = original
        .accepted
        .into_iter()
        .map(|seeded| {
            let mut change = task(&seeded.id, "list");
            change.source_list = Some("list".to_owned());
            change.base = Some(seeded.seq);
            change.updated_at = 2;
            change.data.as_mut().expect("task")["title"] = json!("Edited by a member");
            change
        })
        .collect::<Vec<_>>();
    let first = edits.remove(0);

    let single = Statements::default();
    let result = sync
        .sync(member, 0, vec![first])
        .with_subscriber(single.clone())
        .await
        .expect("single edit");
    assert_eq!(result.accepted.len(), 1);
    let batch = Statements::default();
    let result = sync
        .sync(member, result.cursor, edits)
        .with_subscriber(batch.clone())
        .await
        .expect("batch edits");
    assert_eq!(result.accepted.len(), 50);
    let single = single.0.load(Ordering::Relaxed);
    let batch = batch.0.load(Ordering::Relaxed);
    assert!(single > 0);
    assert_eq!(single, batch);
}
