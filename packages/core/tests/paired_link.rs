use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::PairedLinkEdit;
use taskies_core::{
    Change, DomainError, Kind, RecordRepository, SyncService, testing::MemoryRecords,
};
use uuid::Uuid;

#[tokio::test]
async fn paired_reference_only_changes_the_selected_live_task_and_replays() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let data = json!({
        "id": "exercise",
        "projectId": "training",
        "title": "Cycle",
        "notes": "**Keep**",
        "createdAt": 20,
        "updatedAt": 20,
        "externalFields": { "keep": true },
    });
    let base = service
        .sync(
            owner,
            0,
            vec![Change {
                source_list: None,
                kind: "tasks".to_owned(),
                id: "exercise".to_owned(),
                data: Some(data.clone()),
                updated_at: 20,
                base: None,
            }],
        )
        .await
        .expect("seed selected task")
        .accepted[0]
        .seq;
    let selected = || PairedLinkEdit {
        id: "exercise".to_owned(),
        base,
        server: "https://plan.example.org".to_owned(),
        remote_id: "018bcfe5-6800-7486-acbb-2df5cba90ed0".to_owned(),
        created_at: 20,
    };
    assert!(matches!(
        service.add_paired_link(Uuid::new_v4(), selected()).await,
        Err(DomainError::EntityNotFound { .. })
    ));
    let replacement = PairedLinkEdit {
        created_at: 21,
        ..selected()
    };
    assert!(matches!(
        service.add_paired_link(owner, replacement).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_LINK_CONFLICT"
    ));

    let created = service
        .add_paired_link(owner, selected())
        .await
        .expect("add reference");
    let replay = service
        .add_paired_link(owner, selected())
        .await
        .expect("same reference");
    assert_eq!(replay, created);
    let stored = records
        .find(owner, Kind::Tasks, "exercise")
        .await
        .expect("find")
        .expect("task");
    let saved = stored.data.expect("active");
    let mut copy = saved.clone();
    copy["updatedAt"] = data["updatedAt"].clone();
    assert_eq!(
        copy.as_object_mut().expect("task fields").remove("links"),
        Some(json!([{
            "app": "milestones", "server": "https://plan.example.org",
            "id": "018bcfe5-6800-7486-acbb-2df5cba90ed0",
        }]))
    );
    assert_eq!(copy, data);
    let competing = PairedLinkEdit {
        base: stored.seq,
        remote_id: "01934567-89ab-7cde-8fab-123456789abc".to_owned(),
        ..selected()
    };
    assert!(matches!(
        service.add_paired_link(owner, competing).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PAIRED_LINK_CONFLICT"
    ));
    assert_eq!(
        records
            .find(owner, Kind::Tasks, "exercise")
            .await
            .expect("find")
            .expect("task")
            .data,
        Some(saved)
    );
}
