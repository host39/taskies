use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use serde_json::{Value, json};
use taskies_core::domains::sync::repositories::{JobRecords, VaultJob, VaultStatus};
use taskies_core::domains::sync::services::{
    PairedCompletionEdit, PairedDeletionTarget, PairedTaskCreate, PairedTimeTarget,
};
use taskies_core::testing::{
    MemoryRecords,
    e2ee::{FixedVault, envelope, kid, shared},
};
use taskies_core::{
    Change, DomainError, DomainResult, Kind, RecordRepository, SyncService, Vaults, Write,
};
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
    let before = records.snapshot(owner, u64::MAX).await.expect("snapshot");
    assert!(
        matches!(service.delete_paired_task(owner,target("leaf"),base).await,
        Err(DomainError::BusinessRule {rule_code,..}) if rule_code == "PAIRED_DELETE_UNAVAILABLE")
    );
    assert_eq!(
        records.snapshot(owner, u64::MAX).await.expect("unchanged"),
        before
    );
}

struct List {
    owner: Uuid,
    group: String,
    vault: Arc<FixedVault>,
    records: Arc<MemoryRecords>,
    service: SyncService,
}

impl List {
    fn new(shared: bool) -> Self {
        let owner = Uuid::new_v4();
        let group = taskies_crypto::list_group(&owner.to_string(), "work");
        let vault = FixedVault::managed_list(owner, &group, shared);
        Self::with_vault(owner, group, vault)
    }

    fn waiting_for_renewal() -> (Self, FixedVault) {
        let owner = Uuid::new_v4();
        let group = taskies_crypto::list_group(&owner.to_string(), "work");
        let (due, renewed) = FixedVault::rotated_list(owner, &group);
        (Self::with_vault(owner, group, due), renewed)
    }

    fn renew(&mut self, renewed: FixedVault) {
        assert_ne!(
            self.vault.list_keys(&self.group).kid(),
            renewed.list_keys(&self.group).kid()
        );
        self.vault = Arc::new(renewed);
        self.records = Arc::new(
            self.records
                .as_ref()
                .clone()
                .with_group_keys(self.vault.clone()),
        );
        self.service = SyncService::new(self.records.clone()).vaults(self.vault.clone());
    }

    fn with_vault(owner: Uuid, group: String, vault: FixedVault) -> Self {
        let vault = Arc::new(vault);
        let records = Arc::new(MemoryRecords::default().with_group_keys(vault.clone()));
        let service = SyncService::new(records.clone()).vaults(vault.clone());
        Self {
            owner,
            group,
            vault,
            records,
            service,
        }
    }

    fn change(&self, kind: Kind, id: &str, data: &Value) -> Change {
        Change {
            kind: kind.as_str().into(),
            id: id.into(),
            updated_at: 20,
            base: None,
            source_list: None,
            data: Some(self.vault.list_record(&self.group, kind, id, data)),
        }
    }

    async fn seed(&self, tasks: Vec<Change>) -> taskies_core::Synced {
        let list = json!({"id":"work","name":"Work","createdAt":20,"updatedAt":20});
        let mut batch = vec![self.change(Kind::Projects, "work", &list)];
        batch.extend(tasks);
        let saved = self
            .service
            .sync(self.owner, 0, batch)
            .await
            .expect("seed list");
        assert!(saved.rejected.is_empty());
        saved
    }

    async fn leaf(&self, mut others: Vec<Change>) -> i64 {
        others.push(self.change(Kind::Tasks, "leaf", &task("leaf", None)));
        self.seed(others)
            .await
            .accepted
            .iter()
            .find(|row| row.id == "leaf")
            .expect("task")
            .seq
    }

    async fn account_parent(&self, project: &str) -> i64 {
        let child = self.change(Kind::Tasks, "child", &task("child", Some("leaf")));
        let mut parent = task("leaf", None);
        parent["projectId"] = json!(project);
        self.seed(vec![push("tasks", "leaf", &parent), child])
            .await
            .accepted
            .iter()
            .find(|row| row.id == "leaf")
            .expect("parent")
            .seq
    }

    async fn refused(&self, base: i64) {
        let before = self
            .records
            .snapshot(self.owner, u64::MAX)
            .await
            .expect("snapshot");
        assert!(matches!(
            self.service.update_paired_completion(self.owner, complete("leaf", base)).await,
            Err(DomainError::BusinessRule { rule_code,.. }) if rule_code == "COMPLETION_SYNC_UNAVAILABLE"
        ));
        assert_eq!(
            self.records
                .snapshot(self.owner, u64::MAX)
                .await
                .expect("unchanged"),
            before
        );
    }

    async fn completed(&self, base: i64) {
        self.service
            .update_paired_completion(self.owner, complete("leaf", base))
            .await
            .expect("complete");
        assert!(self.read("leaf", base).await["completedAt"].is_i64());
    }

    async fn read(&self, id: &str, base: i64) -> Value {
        use taskies_crypto::{Part, open_part, parse_shared, testing::keys};

        let row = self
            .records
            .find(self.owner, Kind::Tasks, id)
            .await
            .expect("read")
            .expect("stored task");
        assert!(row.seq > base);
        let record = parse_shared(&row.data.expect("live task")).expect("list envelope");
        assert_eq!(record.list, "work");
        assert_eq!(record.group, self.group);
        let current = self.vault.list_keys(&self.group);
        assert_eq!(record.shared.kid, current.kid().to_string());
        let view = open_part(current, Part::Shared, "tasks", id, &record.shared).expect("task");
        assert!(view["links"].is_null() || view["links"] == json!([]));
        let own = open_part(
            &keys(),
            Part::Own,
            "tasks",
            id,
            &record.own.expect("own fields"),
        )
        .expect("owner");
        assert_eq!(own["links"], task(id, None)["links"]);
        view
    }
}

#[tokio::test]
async fn a_task_in_a_list_of_its_own_key_is_completed() {
    let list = List::new(false);
    let base = list.leaf(vec![]).await;
    list.completed(base).await;
}

#[tokio::test]
async fn an_imported_task_uses_the_private_list_key_and_keeps_its_link_private() {
    let list = List::new(false);
    list.seed(vec![]).await;
    let create = PairedTaskCreate {
        project_id: "work".into(),
        title: "Travel".into(),
        server: SERVER.into(),
        peer_user_id: Uuid::new_v4().to_string(),
        remote_id: REMOTE.into(),
    };
    let saved = list
        .service
        .create_paired_task(list.owner, create)
        .await
        .expect("create");
    assert_eq!(saved.accepted.len(), 1);
    let task = list.read(&saved.accepted[0].id, 0).await;
    assert_eq!(task["title"], "Travel");
    assert_eq!(task["projectId"], "work");
}

#[tokio::test]
async fn a_shared_list_is_unavailable_even_to_its_owner() {
    let list = List::new(true);
    let base = list.leaf(vec![]).await;
    list.refused(base).await;
}

#[tokio::test]
async fn only_children_in_the_same_list_prevent_completion() {
    let list = List::new(false);
    let mut outside = task("outside", Some("leaf"));
    outside["projectId"] = json!("elsewhere");
    let base = list.leaf(vec![push("tasks", "outside", &outside)]).await;
    list.completed(base).await;

    let list = List::new(false);
    let child = list.change(Kind::Tasks, "child", &task("child", Some("leaf")));
    let base = list.leaf(vec![child]).await;
    list.refused(base).await;
}

#[tokio::test]
async fn a_child_still_under_the_account_key_blocks_completion_of_a_private_list_parent() {
    let list = List::new(false);
    let child = push("tasks", "child", &task("child", Some("leaf")));
    let base = list.leaf(vec![child]).await;
    list.refused(base).await;
}

#[tokio::test]
async fn a_private_list_child_blocks_completion_of_a_parent_still_under_the_account_key() {
    let list = List::new(false);
    let base = list.account_parent("work").await;
    list.refused(base).await;
}

#[tokio::test]
async fn a_private_list_child_does_not_block_an_account_task_in_another_project() {
    let list = List::new(false);
    let base = list.account_parent("elsewhere").await;
    let completed = list
        .service
        .update_paired_completion(list.owner, complete("leaf", base))
        .await
        .expect("complete unrelated task");
    assert!(
        completed
            .accepted
            .iter()
            .any(|row| row.id == "leaf" && row.seq > base)
    );
}

#[tokio::test]
async fn a_private_list_awaiting_key_renewal_cannot_be_written() {
    let (list, _) = List::waiting_for_renewal();
    let base = list.leaf(vec![]).await;
    list.refused(base).await;
}

#[tokio::test]
async fn a_task_under_an_earlier_list_key_is_saved_under_the_renewed_key() {
    let (mut list, renewed) = List::waiting_for_renewal();
    let base = list.leaf(vec![]).await;
    list.renew(renewed);
    list.completed(base).await;
}

/// A device renews the list after the first vault read and before the job locks it.
struct DuringRenewal {
    before: Arc<FixedVault>,
    after: Arc<FixedVault>,
    reads: AtomicUsize,
}

#[async_trait::async_trait]
impl Vaults for DuringRenewal {
    async fn with_milestones(
        &self,
        user: Uuid,
        groups: &[String],
        records: JobRecords<'_>,
        job: VaultJob<'_>,
    ) -> DomainResult<()> {
        let vault = if self.reads.fetch_add(1, Ordering::Relaxed) == 0 {
            &self.before
        } else {
            &self.after
        };
        vault.with_milestones(user, groups, records, job).await
    }

    async fn status(&self, user: Uuid) -> DomainResult<Option<VaultStatus>> {
        self.after.status(user).await
    }
}

#[tokio::test]
async fn the_job_reads_keys_again_if_the_list_changed_before_the_lock() {
    let (mut list, renewed) = List::waiting_for_renewal();
    let base = list.leaf(vec![]).await;
    let before = list.vault.clone();
    list.renew(renewed);
    let vaults = Arc::new(DuringRenewal {
        before,
        after: list.vault.clone(),
        reads: AtomicUsize::new(0),
    });
    list.service = SyncService::new(list.records.clone()).vaults(vaults.clone());
    list.completed(base).await;
    assert_eq!(vaults.reads.load(Ordering::Relaxed), 2);
}
