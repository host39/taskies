//! Sharing a list on `PostgreSQL`: the checks of `taskies_core::testing::sharing`, and what only
//! a database can get wrong.

use std::sync::Arc;

use serde_json::json;
use sqlx::PgPool;
use taskies_core::testing::sharing::World;
use taskies_core::{
    Change, Kind, NewMember, RecordRepository, Role, ShareRepository, SyncService, Write,
};
use taskies_database::{SqlxRecordRepository, SqlxShareRepository};
use uuid::Uuid;

/// Four accounts in a throwaway database.
async fn accounts(pool: &PgPool) -> [Uuid; 4] {
    sqlx::raw_sql("CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY)")
        .execute(pool)
        .await
        .expect("auth");
    sqlx::migrate!("./migrations")
        .run(pool)
        .await
        .expect("migrated");
    let users = std::array::from_fn(|_| Uuid::new_v4());
    sqlx::query("INSERT INTO auth.users SELECT * FROM UNNEST($1::uuid[])")
        .bind(users.as_slice())
        .execute(pool)
        .await
        .expect("users");
    users
}

async fn world(pool: PgPool) -> World {
    let users = accounts(&pool).await;
    let shares = Arc::new(SqlxShareRepository::new(pool.clone()));
    World::new(Arc::new(SqlxRecordRepository::new(pool)), shares, users).await
}

/// `owner` shares the list `list` with `member`, who joined.
async fn share(pool: &PgPool, owner: Uuid, list: &str, member: Uuid) {
    let project = json!({ "id": list, "name": list, "createdAt": 1, "updatedAt": 1 });
    let mut transaction = SqlxRecordRepository::new(pool.clone())
        .begin(owner)
        .await
        .expect("begun");
    let write = Write {
        kind: Kind::Projects,
        id: list.to_owned(),
        data: Some(project),
        updated_at: 1,
    };
    transaction.write(&[write]).await.expect("written");
    transaction.commit().await.expect("committed");
    let shares = SqlxShareRepository::new(pool.clone());
    let new = NewMember {
        user: member,
        role: Role::Editor,
        invited_as: "member".to_owned(),
    };
    assert!(shares.invite(owner, list, &new).await.expect("invited"));
    let open = shares.invitations(member).await.expect("open");
    shares.accept(member, open[0].id).await.expect("joined");
    let address: String = sqlx::query_scalar("SELECT invited_as FROM list_members WHERE id = $1")
        .bind(open[0].id)
        .fetch_one(pool)
        .await
        .expect("accepted membership");
    assert!(address.is_empty());
}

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

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn only_the_owner_manages_who_is_in_a_list(pool: PgPool) {
    world(pool).await.checks_membership().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn editors_change_tasks_for_everyone(pool: PgPool) {
    world(pool).await.checks_editing().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn viewers_change_nothing(pool: PgPool) {
    world(pool).await.checks_viewing().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn nothing_outside_the_list_can_be_reached(pool: PgPool) {
    world(pool).await.checks_isolation().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn records_with_the_same_id_stay_apart(pool: PgPool) {
    world(pool).await.checks_same_ids().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_restored_list_stays_private(pool: PgPool) {
    world(pool).await.checks_restored_list().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn people_who_leave_lose_the_list(pool: PgPool) {
    world(pool).await.checks_leaving().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn encryption_ends_sharing(pool: PgPool) {
    world(pool).await.checks_encryption().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn encrypted_accounts_share_through_a_group(pool: PgPool) {
    world(pool).await.checks_encrypted_lists().await;
}

/// Deleting an account takes its lists from the members, and it out of the lists it joined.
#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_deleted_account_leaves_nothing_shared(pool: PgPool) {
    let [first, second, third, _] = accounts(&pool).await;
    share(&pool, first, "one", second).await;
    share(&pool, second, "two", third).await;
    let sync = SyncService::new(Arc::new(SqlxRecordRepository::new(pool.clone())));
    let push = vec![task("milk", "one")];
    sync.sync(first, 0, push).await.expect("synced");
    let before = sync.sync(second, 0, Vec::new()).await.expect("synced");
    assert_eq!(before.pull.len(), 3);

    for user in [first, third] {
        sqlx::query("DELETE FROM auth.users WHERE id = $1")
            .bind(user)
            .execute(&pool)
            .await
            .expect("deleted");
    }
    let after = sync
        .sync(second, before.cursor, Vec::new())
        .await
        .expect("synced");
    let gone: Vec<(&str, bool)> = after
        .pull
        .iter()
        .map(|record| (record.id.as_str(), record.data.is_none()))
        .collect();
    assert_eq!(gone.len(), 2);
    assert!(gone.contains(&("one", true)) && gone.contains(&("milk", true)));
    assert_eq!(after.shares, Some(Vec::new()));
}

/// Two accounts that share a list with each other push at once: no deadlock, and a device that
/// pulled in between misses nothing.
#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn concurrent_pushes_into_each_others_lists_all_arrive(pool: PgPool) {
    let [first, second, ..] = accounts(&pool).await;
    share(&pool, first, "one", second).await;
    share(&pool, second, "two", first).await;
    let sync = Arc::new(SyncService::new(Arc::new(SqlxRecordRepository::new(
        pool.clone(),
    ))));
    let watcher = {
        let sync = Arc::clone(&sync);
        tokio::spawn(async move {
            let (mut cursor, mut seen) = (0, Vec::new());
            while seen.len() < 82 {
                let synced = sync.sync(first, cursor, Vec::new()).await.expect("synced");
                cursor = synced.cursor;
                seen.extend(synced.pull.into_iter().map(|record| record.id));
                tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            }
            seen
        })
    };
    let mut pushes = Vec::new();
    for round in 0..40 {
        for (user, list) in [(first, "two"), (second, "one")] {
            let sync = Arc::clone(&sync);
            pushes.push(tokio::spawn(async move {
                let push = vec![task(&format!("{list}-{round}"), list)];
                sync.sync(user, i64::MAX, push).await.expect("synced")
            }));
        }
    }
    for push in pushes {
        assert_eq!(push.await.expect("joined").accepted.len(), 1);
    }
    let seen = tokio::time::timeout(std::time::Duration::from_secs(20), watcher)
        .await
        .expect("everything arrived")
        .expect("joined");
    assert_eq!(seen.len(), 82);
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn shared_writes_require_the_original_list(pool: PgPool) {
    world(pool).await.checks_origins(false).await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn encrypted_shared_writes_require_the_original_list(pool: PgPool) {
    world(pool).await.checks_origins(true).await;
}
