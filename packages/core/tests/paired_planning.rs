use std::sync::Arc;

use serde_json::json;
use taskies_core::domains::sync::services::{PairedPlanningEdit, PlanningFields};
use taskies_core::{
    Change, DomainError, Kind, RecordRepository, SyncService, testing::MemoryRecords,
};
use uuid::Uuid;

#[tokio::test]
async fn paired_planning_preserves_unrepresented_fields_and_rejects_stale_or_lossy_changes() {
    let owner = Uuid::new_v4();
    let records = Arc::new(MemoryRecords::default());
    let service = SyncService::new(records.clone());
    let data = json!({
        "id": "cycle", "projectId": "training", "title": "Cycle",
        "notes": "**Keep**", "createdAt": 20, "updatedAt": 20,
        "priority": 2, "related": { "keep": true },
        "links": [{ "app": "milestones", "server": "https://plan.example.org", "id": "01934567-89ab-7cde-8fab-123456789abc" }],
    });
    let put = |data, base| Change {
        source_list: None,
        kind: "tasks".into(),
        id: "cycle".into(),
        data: Some(data),
        base,
        updated_at: 20,
    };
    let base = service
        .sync(owner, 0, vec![put(data.clone(), None)])
        .await
        .expect("seed")
        .accepted[0]
        .seq;
    let edit = |base, fields| PairedPlanningEdit {
        id: "cycle".into(),
        base,
        server: "https://plan.example.org".into(),
        remote_id: "01934567-89ab-7cde-8fab-123456789abc".into(),
        fields,
    };
    let schedule = || PlanningFields::Schedule {
        start: Some("2026-12-20".into()),
        due: Some("2026-12-26".into()),
    };
    assert!(matches!(
        service
            .update_paired_planning(Uuid::new_v4(), edit(base, schedule()))
            .await,
        Err(DomainError::EntityNotFound { .. })
    ));
    let dated = service
        .update_paired_planning(owner, edit(base, schedule()))
        .await
        .expect("date-only edit")
        .accepted[0]
        .seq;
    assert!(matches!(
        service.update_paired_planning(owner, edit(base, PlanningFields::Priority(1))).await,
        Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PLANNING_SYNC_CONFLICT"
    ));
    let priority = service
        .update_paired_planning(owner, edit(dated, PlanningFields::Priority(1)))
        .await
        .expect("priority edit")
        .accepted[0]
        .seq;
    let mut stored = records
        .find(owner, Kind::Tasks, "cycle")
        .await
        .expect("find")
        .expect("task")
        .data
        .expect("live");
    assert_eq!(
        stored["start"],
        json!({ "date": "2026-12-20", "time": null })
    );
    assert_eq!(stored["due"], json!({ "date": "2026-12-26", "time": null }));
    assert_eq!(stored["priority"], 1);
    assert_eq!(stored["notes"], data["notes"]);
    assert_eq!(stored["related"], data["related"]);
    assert_eq!(stored["links"], data["links"]);

    stored["due"]["time"] = json!("09:00:00");
    stored["priority"] = json!(4);
    let timed = service
        .sync(owner, 0, vec![put(stored.clone(), Some(priority))])
        .await
        .expect("local edit")
        .accepted[0]
        .seq;
    for fields in [schedule(), PlanningFields::Priority(3)] {
        assert!(matches!(
            service.update_paired_planning(owner, edit(timed, fields)).await,
            Err(DomainError::BusinessRule { rule_code, .. }) if rule_code == "PLANNING_SYNC_UNAVAILABLE"
        ));
    }
    assert_eq!(
        records
            .find(owner, Kind::Tasks, "cycle")
            .await
            .expect("find")
            .expect("task")
            .data,
        Some(stored)
    );
}
