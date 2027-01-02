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
    nul.data = Some(json!({ "id": "l1", "name": "Ho\u{0}me", "createdAt": 1, "updatedAt": 10 }));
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
        records
            .retained_ids(user, Kind::Attachments, None)
            .await
            .expect("ids"),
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
