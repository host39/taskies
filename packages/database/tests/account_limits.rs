mod support;

use std::sync::Arc;

use serde_json::json;
use sqlx::PgPool;
use taskies_core::{Kind, PULL_BYTES, QUOTA_EXCEEDED, RecordRepository, SyncService, Write};
use taskies_database::SqlxRecordRepository;
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn view(id: &str, name: &str) -> Write {
    Write {
        kind: Kind::Views,
        id: id.to_owned(),
        data: Some(json!({"id": id, "name": name})),
        updated_at: 1,
    }
}

fn task(id: &str, list: &str) -> Write {
    Write {
        kind: Kind::Tasks,
        id: id.to_owned(),
        data: Some(json!({"id": id, "projectId": list, "title": id})),
        updated_at: 1,
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn quota_refuses_only_growth_and_rolls_back_the_whole_batch(pool: PgPool) -> Result<()> {
    let [user] = support::accounts(&pool).await;
    let records = SqlxRecordRepository::new(pool.clone());
    let original = view("one", "old");
    let mut tx = records.begin(user).await?;
    tx.write(std::slice::from_ref(&original)).await?;
    tx.commit().await?;

    let before = reconciled(&pool, user).await?;
    let reduced = SqlxRecordRepository::with_record_quota(pool.clone(), 1);
    let mut tx = reduced.begin(user).await?;
    let error = tx
        .write(&[view("one", "new"), view("two", "next")])
        .await
        .unwrap_err();
    assert_eq!(error.code(), QUOTA_EXCEEDED);
    tx.commit().await?;
    assert_eq!(reconciled(&pool, user).await?, before);
    let kept = records.find(user, Kind::Views, "one").await?.unwrap();
    assert_eq!(kept.data, original.data);
    assert!(records.find(user, Kind::Views, "two").await?.is_none());

    let mut tx = reduced.begin(user).await?;
    tx.write(&[Write {
        data: None,
        ..original
    }])
    .await?;
    tx.commit().await?;
    assert!(
        records
            .find(user, Kind::Views, "one")
            .await?
            .unwrap()
            .data
            .is_none()
    );
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn raw_pages_advance_at_the_byte_limit_without_losing_changes(pool: PgPool) -> Result<()> {
    let [user] = support::accounts(&pool).await;
    let records = Arc::new(SqlxRecordRepository::new(pool));
    let mut tx = records.begin(user).await?;
    let name = "a".repeat(PULL_BYTES / 8);
    let writes = (0..9)
        .map(|i| view(&i.to_string(), &name))
        .collect::<Vec<_>>();
    let seqs = tx.write(&writes).await?;
    tx.commit().await?;

    let sync = SyncService::new(records);
    let page = sync.exchange(user, 0, Vec::new()).await?;
    assert!(page.more);
    assert_eq!(page.cursor, seqs[6]);
    let bytes = page
        .pull
        .iter()
        .map(|row| row.data.as_ref().unwrap().get().len())
        .sum::<usize>();
    assert!(bytes <= PULL_BYTES);
    let rest = sync.sync(user, page.cursor, Vec::new()).await?;
    assert!(!rest.more);
    assert_eq!(rest.cursor, seqs[8]);
    assert_eq!(rest.pull[0].data, writes[7].data);
    assert_eq!(rest.pull[1].data, writes[8].data);
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn mixed_pages_keep_order_visibility_and_skipped_revisions(pool: PgPool) -> Result<()> {
    let [member, owner, other] = support::accounts(&pool).await;
    let records = SqlxRecordRepository::new(pool.clone());
    sqlx::query(
        "INSERT INTO list_members (owner_id, user_id, list_id, role, invited_as, accepted_at)
         VALUES ($1, $2, 'first', 'viewer', 'member', now() - interval '1 minute'),
                ($3, $2, 'second', 'viewer', 'member', now()),
                ($1, $2, 'pending', 'viewer', 'member', NULL)",
    )
    .bind(owner)
    .bind(member)
    .bind(other)
    .execute(&pool)
    .await?;

    let mut tx = records.begin(owner).await?;
    let first = tx.write(&[task("collision", "first")]).await?[0];
    tx.commit().await?;
    let mut tx = records.begin(other).await?;
    tx.write(&[task("collision", "second")]).await?;
    tx.commit().await?;
    let mut tx = records.begin(owner).await?;
    tx.write(&[task("invited-only", "pending")]).await?;
    tx.commit().await?;

    let mut expected = Vec::new();
    for batch in 0..4 {
        for (writer, list, shared) in [
            (member, "inbox", false),
            (owner, "first", true),
            (other, "second", true),
        ] {
            let writes = (0..15)
                .map(|index| task(&format!("{list}-{batch}-{index}"), list))
                .collect::<Vec<_>>();
            let mut tx = records.begin(writer).await?;
            let seqs = tx.write(&writes).await?;
            tx.commit().await?;
            expected.extend(
                writes
                    .into_iter()
                    .zip(seqs)
                    .map(|(row, seq)| (shared, row.id, seq)),
            );
        }
        let exits: Vec<(String, i64)> = sqlx::query_as(
            "INSERT INTO record_exits (user_id, kind, id, seq)
             SELECT $1, 'tasks', 'gone-' || $2 || '-' || item, nextval('records_seq')
             FROM generate_series(1, 15) item RETURNING id, seq",
        )
        .bind(member)
        .bind(batch.to_string())
        .fetch_all(&pool)
        .await?;
        expected.extend(exits.into_iter().map(|(id, seq)| (false, id, seq)));
    }

    expected.sort_by_key(|(_, _, seq)| *seq);
    let skip = expected
        .iter()
        .take(24)
        .chain(expected.iter().skip(30).step_by(7))
        .map(|(_, _, seq)| *seq)
        .collect::<Vec<_>>();
    expected.retain(|(_, _, seq)| !skip.contains(seq));
    let (mut reader, _) = records.begin_shared(member, &[]).await?;
    let mut cursor = first;
    let mut actual = Vec::new();
    loop {
        let page = reader.pull_shared(cursor, &skip, 13).await?;
        let Some((_, last)) = page.last() else {
            break;
        };
        assert!(last.seq > cursor);
        cursor = last.seq;
        actual.extend(
            page.into_iter()
                .map(|(shared, row)| (shared, row.id, row.seq)),
        );
        assert!(actual.len() <= expected.len());
    }
    reader.commit().await?;
    assert_eq!(actual, expected);
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn a_busy_account_has_a_bounded_wait_and_another_can_work(pool: PgPool) -> Result<()> {
    let [user, other] = support::accounts(&pool).await;
    let records = SqlxRecordRepository::new(pool);
    let held = records.begin(user).await?;
    let wait = records.begin_shared(user, &[]);
    let (result, independent) = tokio::join!(wait, records.begin(other));
    independent?.commit().await?;
    let Err(error) = result else {
        panic!("writer should be busy")
    };
    assert_eq!(error.code(), "ACCOUNT_BUSY");
    held.commit().await?;
    records.begin(user).await?.commit().await?;
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn pulls_share_locks_but_wait_for_joined_list_writes(pool: PgPool) -> Result<()> {
    let [member, owner] = support::accounts(&pool).await;
    sqlx::query(
        "INSERT INTO list_members (owner_id, user_id, list_id, role, invited_as, accepted_at)
         VALUES ($1, $2, 'joined', 'viewer', 'member', now())",
    )
    .bind(owner)
    .bind(member)
    .execute(&pool)
    .await?;
    let records = Arc::new(SqlxRecordRepository::new(pool.clone()));
    let sync = SyncService::new(records.clone());

    let held = records.begin_pull(member).await?;
    let read = std::time::Duration::from_secs(1);
    let (left, right) = tokio::time::timeout(read, async {
        tokio::join!(
            sync.sync(member, 0, Vec::new()),
            sync.sync(member, 0, Vec::new())
        )
    })
    .await?;
    assert!(left?.pull.is_empty());
    assert!(right?.pull.is_empty());
    held.commit().await?;

    let mut writer = records.begin(owner).await?;
    let seq = writer.write(&[task("late", "joined")]).await?[0];
    let mut pull = Box::pin(sync.sync(member, 0, Vec::new()));
    let waiting = async {
        loop {
            let blocked = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
                 AND mode = 'ShareLock' AND NOT granted AND database =
                 (SELECT oid FROM pg_database WHERE datname = current_database()))",
            )
            .fetch_one(&pool)
            .await?;
            if blocked {
                return Ok::<(), sqlx::Error>(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        _ = pull.as_mut() => panic!("a pull must wait behind its joined list's writer"),
        blocked = tokio::time::timeout(read, waiting) => blocked??,
    }
    writer.commit().await?;
    let pulled = pull.await?;
    assert_eq!(pulled.cursor, seq);
    assert_eq!(pulled.pull.len(), 1);
    assert_eq!(pulled.pull[0].id, "late");
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn a_snapshot_past_its_limit_stays_in_the_database(pool: PgPool) -> Result<()> {
    let [user, empty] = support::accounts(&pool).await;
    let records = SqlxRecordRepository::new(pool);
    let text = "a".repeat(PULL_BYTES);
    let mut tx = records.begin(user).await?;
    tx.write(&[view("one", &text), view("two", &text)]).await?;
    tx.commit().await?;

    let limit = 2 * PULL_BYTES as u64;
    assert!(records.snapshot(user, limit).await?.is_none());
    let all = records.snapshot(user, limit + 1024).await?;
    assert_eq!(all.map(|rows| rows.len()), Some(2));
    assert_eq!(records.snapshot(empty, 0).await?, Some(Vec::new()));
    Ok(())
}

async fn reconciled(pool: &PgPool, owner: Uuid) -> Result<i64> {
    let (stored, measured): (i64, i64) = sqlx::query_as(
        "SELECT coalesce((SELECT bytes FROM record_usage WHERE user_id = $1), 0),
                coalesce(sum(128 + octet_length(id) + coalesce(pg_column_size(data), 0)
                    + coalesce(pg_column_size(paired_deletion), 0)
                    + coalesce(pg_column_size(paired_receipt), 0)), 0)
         FROM records WHERE user_id = $1",
    )
    .bind(owner)
    .fetch_one(pool)
    .await?;
    assert_eq!(stored, measured);
    Ok(stored)
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn usage_tracks_shared_edits_restore_tombstones_and_account_removal(
    pool: PgPool,
) -> Result<()> {
    let [owner, member] = support::accounts(&pool).await;
    sqlx::query(
        "INSERT INTO list_members (owner_id, user_id, list_id, role, invited_as, accepted_at)
         VALUES ($1, $2, 'list', 'editor', 'member', now())",
    )
    .bind(owner)
    .bind(member)
    .execute(&pool)
    .await?;
    let records = SqlxRecordRepository::new(pool.clone());
    let mut tx = records.begin(owner).await?;
    tx.write(&[view("café", &"x".repeat(100_000))]).await?;
    tx.commit().await?;
    let initial = reconciled(&pool, owner).await?;

    let (mut tx, _) = records.begin_shared(member, &[]).await?;
    tx.write_in(
        owner,
        &[Write {
            kind: Kind::Tasks,
            id: "task".into(),
            data: Some(json!({"projectId":"list", "links":[{"app":"milestones","id":"m"}]})),
            updated_at: 2,
        }],
    )
    .await?;
    tx.commit().await?;
    assert!(reconciled(&pool, owner).await? > initial);
    assert_eq!(reconciled(&pool, member).await?, 0);

    // Restore writes new, replaced and removed records together in one batch.
    let mut tx = records.begin(owner).await?;
    let proof =
        taskies_core::testing::e2ee::envelope("pairedDeletion", "task", &json!({"links":[]}));
    tx.write_paired(
        &[
            view("café", "restored"),
            view("new", "added"),
            Write {
                kind: Kind::Tasks,
                id: "task".into(),
                data: None,
                updated_at: 3,
            },
        ],
        &[("task".to_owned(), proof)].into(),
    )
    .await?;
    tx.commit().await?;
    let with_metadata = reconciled(&pool, owner).await?;
    let mut tx = records.begin(owner).await?;
    // A revived task clears its private proof and releases that quota.
    tx.write(&[Write {
        kind: Kind::Tasks,
        id: "task".into(),
        data: Some(json!({"id":"task"})),
        updated_at: 4,
    }])
    .await?;
    tx.commit().await?;
    assert!(reconciled(&pool, owner).await? < with_metadata);

    assert_eq!(records.clear(owner).await?, 3);
    assert_eq!(reconciled(&pool, owner).await?, 0);
    let mut tx = records.begin(owner).await?;
    tx.write(&[view("again", "after clear")]).await?;
    tx.commit().await?;
    assert!(reconciled(&pool, owner).await? > 0);
    sqlx::query("DELETE FROM auth.users WHERE id = $1")
        .bind(owner)
        .execute(&pool)
        .await?;
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM record_usage WHERE user_id = $1")
        .bind(owner)
        .fetch_one(&pool)
        .await?;
    assert_eq!(remaining, 0);
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn parallel_writers_cannot_both_spend_the_last_bytes(pool: PgPool) -> Result<()> {
    let [owner] = support::accounts(&pool).await;
    // One small view fits, but even two empty tombstones cost more than 256 bytes.
    let records = SqlxRecordRepository::with_record_quota(pool.clone(), 256);
    let write = async |id: &str| -> Result<bool> {
        let mut tx = records.begin(owner).await?;
        let result = tx.write(&[view(id, "small")]).await;
        tx.commit().await?;
        if let Err(error) = result {
            assert_eq!(error.code(), QUOTA_EXCEEDED);
            return Ok(false);
        }
        Ok(true)
    };
    let (first, second) = tokio::join!(write("one"), write("two"));
    assert_ne!(first?, second?);
    assert!((1..=256).contains(&reconciled(&pool, owner).await?));
    Ok(())
}
