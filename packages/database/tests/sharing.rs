//! Sharing a list on `PostgreSQL`: the checks of `taskies_core::testing::sharing`, and what only
//! a database can get wrong.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;

use serde_json::json;
use sqlx::{PgConnection, PgPool};
use taskies_core::domains::sharing::KeyStep;
use taskies_core::domains::sync::repositories::VaultStatus;
use taskies_core::testing::e2ee;
use taskies_core::testing::sharing::{SomeVaults, World, group_memberships};
use taskies_core::{
    Change, DomainError, DomainResult, INVITATION_PAGE, Kind, MAX_INVITATIONS,
    MAX_SENDER_INVITATIONS, NewMember, PULL_BYTES, RecordRepository, Role, ShareRepository,
    SyncService, Synced, TOO_MANY_INVITATIONS, Write,
};
use taskies_database::repositories::groups::{GroupKeys, GroupStep};
use taskies_database::{SqlxRecordRepository, SqlxShareRepository};
use uuid::Uuid;

mod support;

async fn accounts(pool: &PgPool) -> [Uuid; 4] {
    support::accounts(pool).await
}

struct FixtureKeys(Arc<SomeVaults>);

#[async_trait]
impl GroupKeys for FixtureKeys {
    async fn hold(
        &self,
        _: &mut PgConnection,
        user: Uuid,
        groups: &[String],
    ) -> DomainResult<HashMap<String, VaultStatus>> {
        group_memberships(self.0.as_ref(), user, groups).await
    }
}

struct FixtureAccept;

#[async_trait]
impl GroupStep for FixtureAccept {
    async fn run(self: Box<Self>, _: &mut PgConnection) -> DomainResult<()> {
        Ok(())
    }
}

fn accept_key() -> KeyStep {
    let step: Box<dyn GroupStep> = Box::new(FixtureAccept);
    KeyStep::new(step)
}

async fn world(pool: PgPool) -> World {
    let users = accounts(&pool).await;
    let shares = Arc::new(SqlxShareRepository::new(pool.clone()));
    let vaults = Arc::new(SomeVaults::default());
    let records =
        SqlxRecordRepository::new(pool).with_group_keys(Arc::new(FixtureKeys(vaults.clone())));
    World::new(Arc::new(records), shares, vaults, accept_key, users).await
}

async fn store_list(pool: &PgPool, owner: Uuid, list: &str) {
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
}

async fn invite(pool: &PgPool, owner: Uuid, list: &str, member: Uuid) -> DomainResult<bool> {
    let new = NewMember {
        user: member,
        role: Role::Editor,
        invited_as: "member".to_owned(),
    };
    SqlxShareRepository::new(pool.clone())
        .invite(owner, list, &new, KeyStep::none())
        .await
}

/// `owner` shares the list `list` with `member`, who joined.
async fn share(pool: &PgPool, owner: Uuid, list: &str, member: Uuid) {
    store_list(pool, owner, list).await;
    assert!(invite(pool, owner, list, member).await.expect("invited"));
    let shares = SqlxShareRepository::new(pool.clone());
    let open = shares.invitations(member, 0).await.expect("open");
    shares
        .accept(member, open[0].id, KeyStep::none())
        .await
        .expect("joined");
    let address: String = sqlx::query_scalar("SELECT invited_as FROM list_members WHERE id = $1")
        .bind(open[0].id)
        .fetch_one(pool)
        .await
        .expect("accepted membership");
    assert!(address.is_empty());
}

/// `owner` invites `member` to `count` lists whose names have `length` characters, one a second.
async fn store_invitations(pool: &PgPool, owner: Uuid, member: Uuid, count: usize, length: usize) {
    sqlx::query(
        "WITH lists AS (
           INSERT INTO records (user_id, kind, id, data, seq, updated_at)
           SELECT $1, 'projects', 'list-' || number,
             jsonb_build_object('id', 'list-' || number, 'name', repeat('x', $4),
                                'createdAt', 1, 'updatedAt', 1),
             nextval('records_seq'), number
           FROM generate_series(1, $3) AS number RETURNING id, updated_at
         )
         INSERT INTO list_members (owner_id, user_id, list_id, role, invited_as, created_at)
         SELECT $1, $2, id, 'viewer', 'member', to_timestamp(updated_at) FROM lists",
    )
    .bind(owner)
    .bind(member)
    .bind(count as i64)
    .bind(length as i32)
    .execute(pool)
    .await
    .expect("open invitations");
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
async fn batched_moves_keep_hidden_conflicts_and_departure_order(pool: PgPool) {
    let [first, second, member, _] = accounts(&pool).await;
    share(&pool, first, "source", member).await;
    share(&pool, second, "destination", member).await;
    let records = Arc::new(SqlxRecordRepository::new(pool));
    let sync = SyncService::new(records.clone());
    let seeded = sync
        .sync(
            first,
            0,
            ["one", "hidden", "two"]
                .map(|id| task(id, "source"))
                .to_vec(),
        )
        .await
        .expect("source records");
    let hidden = sync
        .sync(second, 0, vec![task("hidden", "private")])
        .await
        .expect("destination record");
    let hidden_seq = hidden.accepted[0].seq;
    let changes = seeded
        .accepted
        .into_iter()
        .map(|seeded| {
            let mut change = task(&seeded.id, "destination");
            change.source_list = Some("source".to_owned());
            change.base = Some(seeded.seq);
            change.updated_at = 2;
            change.data.as_mut().expect("task")["updatedAt"] = json!(2);
            change
        })
        .collect();
    let moved = sync.sync(member, 0, changes).await.expect("batch move");
    assert_eq!(
        moved
            .accepted
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["one", "two"]
    );
    assert_eq!(moved.rejected.len(), 1);
    assert_eq!(moved.rejected[0].id, "hidden");
    let current = moved.rejected[0].current.as_ref().expect("current source");
    assert_eq!(
        current.data.as_ref().expect("source data")["projectId"],
        "source"
    );
    assert!(
        records
            .find(first, Kind::Tasks, "hidden")
            .await
            .expect("source lookup")
            .expect("kept source")
            .data
            .is_some()
    );
    assert_eq!(
        records
            .find(second, Kind::Tasks, "hidden")
            .await
            .expect("destination lookup")
            .expect("hidden task")
            .seq,
        hidden_seq
    );
    for accepted in moved.accepted {
        let departure = records
            .find(first, Kind::Tasks, &accepted.id)
            .await
            .expect("source lookup")
            .expect("departure");
        let arrival = records
            .find(second, Kind::Tasks, &accepted.id)
            .await
            .expect("destination lookup")
            .expect("arrival");
        assert!(departure.data.is_none());
        assert!(departure.seq < arrival.seq);
        assert_eq!(arrival.seq, accepted.seq);
        assert_eq!(arrival.data.expect("task")["projectId"], "destination");
    }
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
async fn encrypted_accounts_share_through_a_group(pool: PgPool) {
    world(pool).await.checks_encrypted_lists().await;
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn one_sender_leaves_room_for_the_invitations_of_others(pool: PgPool) {
    let [sender, other, member, _] = accounts(&pool).await;
    store_invitations(&pool, sender, member, MAX_SENDER_INVITATIONS - 1, 1).await;
    for list in ["one", "two", "three"] {
        store_list(&pool, sender, list).await;
    }
    let calls = key_probe(&pool).await;
    let mut tasks = tokio::task::JoinSet::new();
    for list in ["one", "two", "three"] {
        let shares = SqlxShareRepository::new(pool.clone());
        let keys = key_step(&calls, false);
        tasks.spawn(async move {
            let new = NewMember {
                user: member,
                role: Role::Editor,
                invited_as: "member".to_owned(),
            };
            shares.invite(sender, list, &new, keys).await
        });
    }
    let (invited, refused): (Vec<_>, Vec<_>) =
        tasks.join_all().await.into_iter().partition(Result::is_ok);
    assert_eq!((invited.len(), refused.len()), (1, 2));
    for error in refused.into_iter().filter_map(Result::err) {
        assert_eq!(error.code(), TOO_MANY_INVITATIONS);
    }
    assert_eq!(saved_key_changes(&pool).await, 1, "no key for the refused");

    store_list(&pool, other, "other").await;
    assert!(
        invite(&pool, other, "other", member)
            .await
            .expect("room for others")
    );

    // An answer makes room again.
    let shares = SqlxShareRepository::new(pool.clone());
    let oldest = shares.invitations(member, 0).await.expect("open")[0].id;
    assert!(shares.decline(member, oldest).await.expect("declined"));
    store_list(&pool, sender, "four").await;
    assert!(
        invite(&pool, sender, "four", member)
            .await
            .expect("invited")
    );
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn an_account_has_a_limit_for_the_invitations_of_everybody(pool: PgPool) {
    let [sender, other, member, _] = accounts(&pool).await;
    store_invitations(&pool, other, member, MAX_INVITATIONS, 1).await;
    store_list(&pool, sender, "one").await;
    let refused = invite(&pool, sender, "one", member)
        .await
        .expect_err("no room");
    assert_eq!(refused.code(), TOO_MANY_INVITATIONS);
    let shares = SqlxShareRepository::new(pool.clone());
    let open = shares.invitation_count(member).await.expect("counted");
    assert_eq!(open, MAX_INVITATIONS);
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn invitations_come_in_bounded_pages(pool: PgPool) {
    let [owner, large, member, other] = accounts(&pool).await;
    let shares = SqlxShareRepository::new(pool.clone());
    let read = async |user| {
        let (mut pages, mut lists) = (Vec::new(), Vec::new());
        loop {
            let page = shares.invitations(user, lists.len()).await.expect("page");
            if page.is_empty() {
                return (pages, lists);
            }
            pages.push(page.len());
            lists.extend(page.into_iter().map(|open| (open.list, open.id)));
        }
    };
    let count = 2 * INVITATION_PAGE + 5;
    store_invitations(&pool, owner, member, count, 1).await;
    let (pages, lists) = read(member).await;
    assert_eq!(pages, [INVITATION_PAGE, INVITATION_PAGE, 5]);
    for (index, (list, _)) in lists.iter().enumerate() {
        assert_eq!(*list, format!("list-{}", index + 1), "oldest first");
    }

    // One project can be as large as a page.
    store_invitations(&pool, large, other, 5, PULL_BYTES * 2 / 5).await;
    assert_eq!(read(other).await.0, [2, 2, 1]);
    sqlx::query("UPDATE records SET data = data || jsonb_build_object('name', repeat('x', $2)) WHERE user_id = $1")
        .bind(large)
        .bind(PULL_BYTES as i32)
        .execute(&pool)
        .await
        .expect("larger projects");
    assert_eq!(read(other).await.0, [1; 5]);

    // Only the invited account finds a single invitation, on whichever page it is.
    let (list, id) = lists.last().expect("last").clone();
    let found = shares.invitation(member, id).await.expect("read");
    assert_eq!(found.expect("open").list, list);
    for user in [owner, other] {
        assert_eq!(shares.invitation(user, id).await.expect("read"), None);
    }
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
    async fn sync_after_contention(
        sync: &SyncService,
        user: Uuid,
        cursor: i64,
        push: &[Change],
    ) -> Synced {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                match sync.sync(user, cursor, push.to_vec()).await {
                    Err(error) if error.code() == "ACCOUNT_BUSY" => {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    result => return result.expect("synced"),
                }
            }
        })
        .await
        .expect("account becomes available")
    }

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
                let synced = sync_after_contention(&sync, first, cursor, &[]).await;
                cursor = synced.cursor;
                seen.extend(synced.pull.into_iter().map(|record| record.id));
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            seen
        })
    };
    let mut pushes = Vec::new();
    for round in 0..40 {
        for (user, list) in [(first, "two"), (second, "one")] {
            let sync = Arc::clone(&sync);
            pushes.push(tokio::spawn(async move {
                let push = [task(&format!("{list}-{round}"), list)];
                sync_after_contention(&sync, user, i64::MAX, &push).await
            }));
        }
    }
    for push in pushes {
        assert_eq!(push.await.expect("joined").accepted.len(), 1);
    }
    let seen = tokio::time::timeout(Duration::from_secs(20), watcher)
        .await
        .expect("everything arrived")
        .expect("joined");
    assert_eq!(seen.len(), 82);
    let expected: HashSet<_> = ["one", "two"]
        .into_iter()
        .flat_map(|list| {
            std::iter::once(list.to_owned())
                .chain((0..40).map(move |round| format!("{list}-{round}")))
        })
        .collect();
    assert_eq!(seen.into_iter().collect::<HashSet<_>>(), expected);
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

/// Records a transaction-local side effect without depending on RSAuth's storage schema.
struct ProbeStep {
    calls: Arc<AtomicUsize>,
    fail: bool,
}

#[async_trait]
impl GroupStep for ProbeStep {
    async fn run(self: Box<Self>, connection: &mut PgConnection) -> DomainResult<()> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        sqlx::query("INSERT INTO key_changes DEFAULT VALUES")
            .execute(connection)
            .await
            .expect("write key change probe");
        if self.fail {
            return Err(DomainError::business_rule(
                "Key change refused.",
                "KEYS_REFUSED",
            ));
        }
        Ok(())
    }
}

async fn key_probe(pool: &PgPool) -> Arc<AtomicUsize> {
    sqlx::query("CREATE TABLE key_changes (id bigint GENERATED ALWAYS AS IDENTITY)")
        .execute(pool)
        .await
        .expect("create transaction probe");
    Arc::new(AtomicUsize::new(0))
}

async fn saved_key_changes(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM key_changes")
        .fetch_one(pool)
        .await
        .expect("count committed key changes")
}

fn key_step(calls: &Arc<AtomicUsize>, fail: bool) -> KeyStep {
    let step: Box<dyn GroupStep> = Box::new(ProbeStep {
        calls: Arc::clone(calls),
        fail,
    });
    KeyStep::new(step)
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_failed_key_change_leaves_no_member(pool: PgPool) {
    let [owner, existing, candidate, _] = accounts(&pool).await;
    share(&pool, owner, "one", existing).await;
    let calls = key_probe(&pool).await;
    let shares = SqlxShareRepository::new(pool.clone());
    let member = NewMember {
        user: candidate,
        role: Role::Editor,
        invited_as: "candidate".to_owned(),
    };

    shares
        .invite(owner, "one", &member, key_step(&calls, true))
        .await
        .expect_err("the key change was refused");

    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert!(
        shares
            .invitations(candidate, 0)
            .await
            .expect("open")
            .is_empty()
    );
    assert_eq!(saved_key_changes(&pool).await, 0);
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_member_who_is_gone_leaves_the_key_alone(pool: PgPool) {
    let [owner, member, ..] = accounts(&pool).await;
    share(&pool, owner, "one", member).await;
    let calls = key_probe(&pool).await;
    let shares = SqlxShareRepository::new(pool.clone());

    assert!(
        shares
            .remove(owner, "one", member, key_step(&calls, false))
            .await
            .expect("removed")
    );
    assert!(
        !shares
            .remove(owner, "one", member, key_step(&calls, false))
            .await
            .expect("already removed")
    );

    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(saved_key_changes(&pool).await, 1);
}

struct SignalStep(tokio::sync::oneshot::Sender<()>);

#[async_trait]
impl GroupStep for SignalStep {
    async fn run(self: Box<Self>, _: &mut PgConnection) -> DomainResult<()> {
        self.0.send(()).expect("test waits for the key step");
        Ok(())
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn the_key_step_runs_before_the_account_lock(pool: PgPool) {
    let [owner, member, ..] = accounts(&pool).await;
    share(&pool, owner, "one", member).await;
    let records = SqlxRecordRepository::new(pool.clone());
    let sync = records.begin(owner).await.expect("hold owner lock");
    let shares = SqlxShareRepository::new(pool);
    let (entered, waiting) = tokio::sync::oneshot::channel();
    let step: Box<dyn GroupStep> = Box::new(SignalStep(entered));
    let removal = tokio::spawn(async move {
        shares
            .remove(owner, "one", member, KeyStep::new(step))
            .await
    });

    tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("key step while owner lock is held")
        .expect("key step ran");
    sync.commit().await.expect("release owner lock");
    assert!(removal.await.expect("joined").expect("removed"));
}

struct RotatingKey;

#[async_trait]
impl GroupKeys for RotatingKey {
    async fn hold(
        &self,
        connection: &mut PgConnection,
        _: Uuid,
        groups: &[String],
    ) -> DomainResult<HashMap<String, VaultStatus>> {
        let version: i32 = sqlx::query_scalar("SELECT version FROM group_version FOR SHARE")
            .fetch_one(connection)
            .await
            .expect("hold test group");
        // The first share can keep the private key. A later rotation replaces it.
        let mut status = if version < 2 {
            e2ee::status(&e2ee::kid())
        } else {
            e2ee::status(&e2ee::group_kid())
        };
        if version == 0 {
            status.epoch = 0;
        }
        Ok(groups
            .iter()
            .map(|group| (group.clone(), status.clone()))
            .collect())
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_job_holds_the_private_group_until_commit_even_when_sharing_keeps_the_key(pool: PgPool) {
    let [owner, ..] = accounts(&pool).await;
    sqlx::raw_sql(
        "CREATE TABLE group_version (version integer); INSERT INTO group_version VALUES (0)",
    )
    .execute(&pool)
    .await
    .expect("private group");
    let records = SqlxRecordRepository::new(pool.clone()).with_group_keys(Arc::new(RotatingKey));
    let groups = ["one".to_owned()];
    let (job, private) = records.begin_job(owner, &groups).await.expect("first job");
    assert_eq!(private["one"].epoch, 0);

    let blocked = sqlx::query("SELECT version FROM group_version FOR UPDATE NOWAIT")
        .fetch_one(&pool)
        .await
        .expect_err("the job still holds the private group");
    assert_eq!(
        blocked
            .as_database_error()
            .and_then(sqlx::error::DatabaseError::code)
            .as_deref(),
        Some("55P03")
    );
    job.commit().await.expect("finish private job");
    sqlx::query("UPDATE group_version SET version = 1")
        .execute(&pool)
        .await
        .expect("share group");

    let (next, shared) = records.begin_job(owner, &groups).await.expect("next job");
    assert_eq!(shared["one"].kid, private["one"].kid);
    assert_eq!(shared["one"].epoch, 1);
    next.commit().await.expect("finish next job");
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_replaced_key_waits_for_the_sync_and_the_other_way_round(pool: PgPool) {
    let [owner, ..] = accounts(&pool).await;
    sqlx::raw_sql(
        "CREATE TABLE group_version (version integer); INSERT INTO group_version VALUES (1)",
    )
    .execute(&pool)
    .await
    .expect("initialize group revision probe");
    let records = SqlxRecordRepository::new(pool.clone()).with_group_keys(Arc::new(RotatingKey));
    let groups = ["one".to_owned()];

    let (first_sync, held) = records
        .begin_shared(owner, &groups)
        .await
        .expect("begin sync");
    assert_eq!(held["one"], e2ee::status(&e2ee::kid()));

    let mut rotation = pool.begin().await.expect("begin rotation");
    let mut update =
        Box::pin(sqlx::query("UPDATE group_version SET version = 2").execute(&mut *rotation));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut update)
            .await
            .is_err()
    );
    first_sync.commit().await.expect("finish sync");
    update.await.expect("rotate group key");

    let mut waiting_sync = Box::pin(records.begin_shared(owner, &groups));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting_sync)
            .await
            .is_err()
    );
    rotation.commit().await.expect("finish rotation");
    let (second_sync, held) = waiting_sync.await.expect("begin sync after rotation");
    assert_eq!(held["one"], e2ee::status(&e2ee::group_kid()));
    second_sync.commit().await.expect("finish sync");
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_membership_serialization_failure_rolls_back_the_key_change(pool: PgPool) {
    let [owner, member, candidate, _] = accounts(&pool).await;
    share(&pool, owner, "one", member).await;
    let calls = key_probe(&pool).await;
    sqlx::raw_sql(
        "CREATE FUNCTION refuse_member_write() RETURNS trigger AS
            'BEGIN RAISE EXCEPTION USING ERRCODE = ''40001''; END' LANGUAGE plpgsql;
         CREATE TRIGGER refuse_member_write BEFORE INSERT ON list_members
            FOR EACH ROW EXECUTE FUNCTION refuse_member_write()",
    )
    .execute(&pool)
    .await
    .expect("force a replayable failure after the key step");
    let shares = SqlxShareRepository::new(pool.clone());
    let added = NewMember {
        user: candidate,
        role: Role::Editor,
        invited_as: "candidate".to_owned(),
    };

    let failure = shares
        .invite(owner, "one", &added, key_step(&calls, false))
        .await
        .expect_err("the membership write was refused");
    assert_eq!(failure.code(), "SHARING_CONFLICT");
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(saved_key_changes(&pool).await, 0);
    assert!(
        shares
            .invitations(candidate, 0)
            .await
            .expect("open")
            .is_empty()
    );
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn a_private_group_keeps_its_records_and_requires_an_accepted_role(pool: PgPool) {
    let mut world = world(pool.clone()).await;
    world.checks_private_group().await;
    let group: String = sqlx::query_scalar(
        "SELECT group_id FROM records WHERE user_id = $1 AND kind = 'projects' AND id = 'books'",
    )
    .bind(world.owner)
    .fetch_one(&pool)
    .await
    .expect("stored list group");
    assert_eq!(
        group,
        taskies_crypto::list_group(&world.owner.to_string(), "books")
    );
}
