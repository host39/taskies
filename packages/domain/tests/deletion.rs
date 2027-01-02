use std::collections::BTreeMap;

use serde::Deserialize;
use taskies_domain::deletion::{DeletionData, DeletionKind, plan};
use taskies_domain::{Attachment, Label, Project, SavedFilter, Section, Task, TimeEntry};

#[derive(Deserialize)]
struct Fixture {
    rows: Rows,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rows {
    projects: Vec<Project>,
    sections: Vec<Section>,
    tasks: Vec<Task>,
    time_entries: Vec<TimeEntry>,
    attachments: Vec<Attachment>,
    labels: Vec<Label>,
    filters: Vec<SavedFilter>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    kind: DeletionKind,
    id: String,
    deleted: Vec<String>,
    #[serde(default)]
    label_changes: BTreeMap<String, Vec<String>>,
}

#[test]
fn plans_the_same_deletions_for_each_caller() {
    let Fixture { rows, cases } =
        serde_json::from_str(include_str!("fixtures/deletion.json")).expect("deletion fixture");
    for case in cases {
        let data = DeletionData {
            projects: &rows.projects,
            sections: &rows.sections,
            tasks: &rows.tasks,
            entries: &rows.time_entries,
            attachments: &rows.attachments,
            labels: &rows.labels,
            filters: &rows.filters,
            ..DeletionData::default()
        };
        let result = plan(data, case.kind, &case.id, 3).expect("deletion plan");
        let mut removed: Vec<_> = result
            .deleted
            .records()
            .map(|(kind, id)| format!("{}:{id}", kind.as_str()))
            .collect();
        removed.sort();
        assert_eq!(removed, case.deleted, "{}", case.id);
        let labels: BTreeMap<_, _> = result
            .changed_tasks
            .into_iter()
            .map(|task| (task.id, task.labels))
            .collect();
        assert_eq!(labels, case.label_changes);
    }
}
