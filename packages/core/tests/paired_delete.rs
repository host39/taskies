use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedDeletionTarget;
use taskies_core::{Change, DomainError, SyncService, testing::MemoryRecords};
use uuid::Uuid;

#[tokio::test]
async fn paired_delete_requires_the_current_link_and_exact_live_leaf_revision() {
    let owner = Uuid::new_v4();
    let service = SyncService::new(Arc::new(MemoryRecords::default()));
    let remote_id = "01934567-89ab-7cde-8fab-123456789abc";
    let server = "https://plan.example.org";
    let task = |id: &str, parent| Change {
        source_list: None,
        kind: "tasks".into(),
        id: id.into(),
        base: None,
        updated_at: 20,
        data: Some(json!({
            "id": id, "projectId": "p", "parentId": parent, "title": "Keep until proven",
            "createdAt": 20, "updatedAt": 20,
            "links": [{ "app": "milestones", "server": server, "id": remote_id }],
        })),
    };
    let target = |id: &str| PairedDeletionTarget {
        id: id.into(),
        server: server.into(),
        remote_id: remote_id.into(),
    };
    let seeded = service
        .sync(
            owner,
            0,
            vec![
                task("leaf", None),
                task("parent", None),
                task("child", Some("parent")),
            ],
        )
        .await
        .expect("seed");
    let leaf = seeded
        .accepted
        .iter()
        .find(|row| row.id == "leaf")
        .expect("leaf")
        .seq;
    let parent = seeded
        .accepted
        .iter()
        .find(|row| row.id == "parent")
        .expect("parent")
        .seq;
    assert!(matches!(
        service.delete_paired_task(owner, target("leaf"), leaf + 1).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_DELETE_CONFLICT"
    ));
    assert!(matches!(
        service.delete_paired_task(owner, target("parent"), parent).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_DELETE_UNAVAILABLE"
    ));
    let wrong = PairedDeletionTarget {
        server: "https://other.example.org".into(),
        ..target("leaf")
    };
    assert!(matches!(
        service.delete_paired_task(owner, wrong, leaf).await,
        Err(DomainError::BusinessRule { .. })
    ));
    assert!(
        service
            .paired_deletion_state(Uuid::new_v4(), target("leaf"))
            .await
            .expect("foreign")
            .pull
            .is_empty()
    );

    let live = service
        .paired_deletion_state(owner, target("leaf"))
        .await
        .expect("live");
    assert_eq!(live.pull[0].seq, leaf);
    assert!(live.pull[0].data.is_some());
    let deleted = service
        .delete_paired_task(owner, target("leaf"), leaf)
        .await
        .expect("delete leaf");
    let proof = service
        .paired_deletion_state(owner, target("leaf"))
        .await
        .expect("tombstone");
    assert_eq!(proof.pull[0].seq, deleted.accepted[0].seq);
    assert!(proof.pull[0].data.is_none());
    assert!(
        service
            .paired_deletion_state(owner, target("child"))
            .await
            .expect("untouched child")
            .pull[0]
            .data
            .is_some()
    );
}
