use std::sync::Arc;

use serde_json::{Value, json};
use taskies_core::domains::sync::services::{
    PairedCompletionEdit, PairedDeletionTarget, PairedTimeTarget,
};
use taskies_core::testing::{
    MemoryRecords,
    e2ee::{FixedVault, envelope, kid, shared},
};
use taskies_core::{Change, DomainError, Kind, RecordRepository, SyncService, Write};
use uuid::Uuid;

const SERVER: &str = "https://plan.example.org";
const REMOTE: &str = "01934567-89ab-7cde-8fab-123456789abc";

fn task(id: &str, parent: Option<&str>) -> Value {
    json!({"id":id,"projectId":"work","title":"Private","parentId":parent,
        "createdAt":20,"updatedAt":20,"links":[{"app":"milestones","server":SERVER,"id":REMOTE}]})
}

fn push(kind: &str, id: &str, data: &Value) -> Change {
    Change {
        kind: kind.into(),
        id: id.into(),
        updated_at: 20,
        base: None,
        source_list: None,
        data: Some(envelope(kind, id, data)),
    }
}

fn complete(id: &str, base: i64) -> PairedCompletionEdit {
    PairedCompletionEdit {
        id: id.into(),
        server: SERVER.into(),
        remote_id: REMOTE.into(),
        base,
        done: true,
    }
}

fn target(id: &str) -> PairedDeletionTarget {
    PairedDeletionTarget {
        id: id.into(),
        server: SERVER.into(),
        remote_id: REMOTE.into(),
    }
}

#[tokio::test]
async fn child_and_time_scans_reach_beyond_the_first_page_without_opening_other_lists() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone()).vaults(Arc::new(FixedVault::managed()));
    let mut batch = vec![push("tasks", "parent", &task("parent", None))];
    for index in 0..40 {
        let id = format!("other-{index}");
        batch.push(push("tasks", &id, &task(&id, None)));
        batch.push(push(
            "timeEntries",
            &id,
            &json!({"id":id,"taskId":"other",
            "startedAt":20, "endedAt":50, "createdAt":20, "updatedAt":50}),
        ));
    }
    batch.push(push("tasks", "child", &task("child", Some("parent"))));
    batch.push(push(
        "timeEntries",
        "wanted",
        &json!({"id":"wanted","taskId":"parent",
        "startedAt":20,"endedAt":50,"createdAt":20,"updatedAt":50}),
    ));
    let saved = service.sync(owner, 0, batch).await.expect("seed");
    assert!(saved.rejected.is_empty());
    let base = saved
        .accepted
        .iter()
        .find(|row| row.id == "parent")
        .expect("parent")
        .seq;
    // A group envelope belongs to a different project and is never opened with the account key.
    let mut tx = records.begin(owner).await.expect("begin");
    let group = tx
        .write(&[Write {
            kind: Kind::Tasks,
            id: "group".into(),
            data: Some(shared(
                ["tasks", "group"],
                ["team", "project-key"],
                &json!({"id":"group","projectId":"team"}),
                None,
            )),
            updated_at: 30,
        }])
        .await
        .expect("group")[0];
    tx.commit().await.expect("commit");
    let before = records.status(owner).await.expect("status");
    for edit in [complete("parent", base), complete("group", group)] {
        assert!(
            matches!(service.update_paired_completion(owner, edit).await,
            Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "COMPLETION_SYNC_UNAVAILABLE")
        );
    }
    assert_eq!(records.status(owner).await.expect("unchanged"), before);
    let time = service
        .paired_time(
            owner,
            PairedTimeTarget {
                id: "parent".into(),
                server: SERVER.into(),
                remote_id: REMOTE.into(),
            },
        )
        .await
        .expect("time");
    assert_eq!(time.entries.len(), 1);
    assert_eq!(time.entries[0].id, "wanted");
    let child = saved
        .accepted
        .iter()
        .find(|row| row.id == "child")
        .expect("child")
        .seq;
    service
        .update_paired_completion(owner, complete("child", child))
        .await
        .expect("unrelated shared project");
}

#[tokio::test]
async fn device_only_deletion_is_accepted_but_never_becomes_a_server_proof() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let vault = Arc::new(FixedVault::default());
    vault.set(Some(kid()));
    let service = SyncService::new(records.clone()).vaults(vault);
    let change = push("tasks", "leaf", &task("leaf", None));
    let base = service
        .sync(owner, 0, vec![change.clone()])
        .await
        .expect("seed")
        .accepted[0]
        .seq;
    assert!(
        service
            .delete_paired_task(owner, target("leaf"), base)
            .await
            .is_err()
    );
    let deleted = service
        .sync(
            owner,
            0,
            vec![Change {
                base: Some(base),
                data: None,
                ..change
            }],
        )
        .await
        .expect("device deletion");
    assert_eq!(deleted.accepted.len(), 1);
    let managed = SyncService::new(records).vaults(Arc::new(FixedVault::managed()));
    let state = managed
        .paired_deletion_state(owner, target("leaf"))
        .await
        .expect("check");
    assert!(state.pull.is_empty());
}

#[tokio::test]
async fn a_valid_envelope_for_another_task_cannot_authorize_a_paired_write() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone()).vaults(Arc::new(FixedVault::managed()));
    let mut swapped = push("tasks", "other", &task("leaf", None));
    swapped.id = "leaf".into();
    let base = service
        .sync(owner, 0, vec![swapped])
        .await
        .expect("opaque seed")
        .accepted[0]
        .seq;
    let before = records.snapshot(owner).await.expect("snapshot");
    assert!(
        matches!(service.delete_paired_task(owner,target("leaf"),base).await,
        Err(DomainError::BusinessRule {rule_code,..}) if rule_code == "PAIRED_DELETE_UNAVAILABLE")
    );
    assert_eq!(records.snapshot(owner).await.expect("unchanged"), before);
}

#[tokio::test]
async fn a_task_in_a_list_of_its_own_key_is_completed() {
    use taskies_crypto::{Part, open_part, parse_shared, testing::keys};

    let owner = Uuid::new_v4();
    let group = Uuid::new_v4().to_string();
    let vault = Arc::new(FixedVault::managed_list(owner, &group, false));
    let records = Arc::new(MemoryRecords::default().with_group_keys(vault.clone()));
    let service = SyncService::new(records.clone()).vaults(vault.clone());
    let change = |kind: Kind, id: &str, data: &Value| Change {
        kind: kind.as_str().into(),
        id: id.into(),
        updated_at: 20,
        base: None,
        source_list: None,
        data: Some(vault.list_record(&group, kind, id, data)),
    };
    let list = json!({"id":"work","name":"Work","createdAt":20,"updatedAt":20});
    let linked = task("leaf", None);
    let batch = vec![
        change(Kind::Projects, "work", &list),
        change(Kind::Tasks, "leaf", &linked),
    ];
    let saved = service
        .sync(owner, 0, batch)
        .await
        .expect("seed private list");
    assert!(saved.rejected.is_empty());
    let base = saved
        .accepted
        .iter()
        .find(|row| row.id == "leaf")
        .expect("task")
        .seq;
    service
        .update_paired_completion(owner, complete("leaf", base))
        .await
        .expect("complete");
    let row = records
        .find(owner, Kind::Tasks, "leaf")
        .await
        .expect("read")
        .expect("stored task");
    assert!(row.seq > base);
    let record = parse_shared(&row.data.expect("live task")).expect("list envelope");
    assert_eq!(record.list, "work");
    assert_eq!(record.group, group);
    let current = vault.list_keys(&group);
    assert_eq!(record.shared.kid, current.kid().to_string());
    let view = open_part(current, Part::Shared, "tasks", "leaf", &record.shared).expect("task");
    assert!(view["completedAt"].is_i64());
    assert!(view["links"].is_null() || view["links"] == json!([]));
    let own = open_part(
        &keys(),
        Part::Own,
        "tasks",
        "leaf",
        &record.own.expect("own fields"),
    )
    .expect("owner");
    assert_eq!(own["links"], linked["links"]);
}
