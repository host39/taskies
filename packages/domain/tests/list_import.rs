use serde_json::json;
use taskies_domain::list_import::{ListData, copy_list, merge_list};
use taskies_domain::sync::{Kind, member_view};
use taskies_domain::{DomainError, NewProject, NewSection, NewTask};

fn list() -> ListData {
    let project = NewProject {
        name: "Books".into(),
        account: Some("account".into()),
        parent_id: Some("private".into()),
        ..Default::default()
    }
    .create("list".into(), 1)
    .unwrap();
    let section = NewSection {
        project_id: project.id.clone(),
        name: "Reading".into(),
        order: 0.0,
    }
    .create("section".into(), 1)
    .unwrap();
    let task = NewTask {
        title: "Read".into(),
        project_id: project.id.clone(),
        section_id: Some(section.id.clone()),
        labels: vec!["private".into()],
        ..Default::default()
    };
    let parent = task.clone().create("parent".into(), 1).unwrap();
    let child = NewTask {
        parent_id: Some(parent.id.clone()),
        ..task
    }
    .create("child".into(), 1)
    .unwrap();
    ListData {
        project,
        sections: vec![section],
        tasks: vec![child, parent],
    }
}

fn copy(source: ListData, id: &str) -> ListData {
    copy_list(
        source,
        id.into(),
        "account".into(),
        vec![format!("{id}-section")],
        vec![format!("{id}-child"), format!("{id}-parent")],
    )
    .unwrap()
}

fn merge(source: ListData, destination: ListData) -> Result<ListData, DomainError> {
    let tasks = (0..source.tasks.len())
        .map(|i| format!("new-{i}"))
        .collect();
    merge_list(source, destination, vec!["new-section".into()], tasks)
}

#[test]
fn copies_remap_the_tree_without_replacing_original_identities() {
    let source = list();
    assert!(json!(source.tasks[0]).get("sourceId").is_none());
    let first = copy(source, "first");
    let second = copy(first, "second");
    assert_eq!(second.project.source_id.as_deref(), Some("list"));
    assert_eq!(second.project.parent_id, None);
    assert_eq!(second.sections[0].source_id.as_deref(), Some("section"));
    assert_eq!(second.sections[0].project_id, "second");
    let child = &second.tasks[0];
    assert_eq!(child.id, "second-child");
    assert_eq!(child.project_id, "second");
    assert_eq!(child.parent_id.as_deref(), Some("second-parent"));
    assert_eq!(child.section_id.as_deref(), Some("second-section"));
    assert!(child.labels.is_empty());
    assert_eq!(
        member_view(Kind::Tasks, &json!(child)).unwrap()["sourceId"],
        "child"
    );
    assert_eq!(
        member_view(Kind::Projects, &json!(second.project)).unwrap()["sourceId"],
        "list"
    );
    assert_eq!(
        member_view(Kind::Sections, &json!(second.sections[0])).unwrap()["sourceId"],
        "section"
    );
}

#[test]
fn newer_source_edits_use_destination_ids_and_keep_private_fields() {
    let mut destination = list();
    destination.tasks[0].labels = vec!["mine".into()];
    let mut source = copy(list(), "other");
    source.tasks[0].updated_at = 2;
    source.tasks[0].title = "Read chapter one".into();
    source.tasks[0].labels = vec!["theirs".into()];
    source.tasks[1].title = "Tied edit".into();
    source.sections[0].name = "Now".into();
    source.sections[0].updated_at = 2;
    let changes = merge(source.clone(), destination.clone()).unwrap();
    assert_eq!(changes.project, destination.project);
    assert_eq!(changes.sections[0].id, "section");
    assert_eq!(changes.sections[0].name, "Now");
    assert_eq!(changes.tasks.len(), 1);
    let child = &changes.tasks[0];
    assert_eq!(child.id, "child");
    assert_eq!(child.source_id, None);
    assert_eq!(child.parent_id.as_deref(), Some("parent"));
    assert_eq!(child.section_id.as_deref(), Some("section"));
    assert_eq!(child.labels, ["mine"]);
    assert_eq!(child.title, "Read chapter one");
    destination.tasks[0] = child.clone();
    destination.sections = changes.sections;
    destination.tasks[1].updated_at = 3;
    let repeat = merge(source, destination).unwrap();
    assert!(repeat.tasks.is_empty() && repeat.sections.is_empty());
}

#[test]
fn missing_tasks_are_added_without_deleting_destination_only_rows() {
    let mut destination = copy(list(), "local");
    destination.tasks[0].source_id = Some("unrelated".into());
    let changes = merge(list(), destination).unwrap();
    assert_eq!(changes.tasks.len(), 1);
    assert_eq!(changes.tasks[0].id, "new-0");
    assert_eq!(changes.tasks[0].source_id.as_deref(), Some("child"));
    assert_eq!(changes.tasks[0].parent_id.as_deref(), Some("local-parent"));
    assert!(changes.tasks[0].labels.is_empty());
}

#[test]
fn unrelated_lists_and_accounts_cannot_merge() {
    let mut destination = copy(list(), "local");
    destination.project.account = Some("elsewhere".into());
    assert!(merge(list(), destination.clone()).is_err());
    destination.project.account = Some("account".into());
    destination.project.source_id = Some("different".into());
    assert!(merge(list(), destination).is_err());
    assert!(merge(list(), list()).is_err());
}

#[test]
fn ambiguous_ids_and_incomplete_trees_fail_before_a_plan_is_returned() {
    let destination = copy(list(), "local");
    for id in ["parent", "", "a\nb"] {
        let mut source = list();
        source.tasks[0].source_id = Some(id.into());
        assert!(merge(source, destination.clone()).is_err());
    }
    let mut source = list();
    source.tasks.pop();
    assert!(merge(source, destination.clone()).is_err());
    for ids in [vec![], vec!["a", "a"], vec!["a", "local-child"]] {
        assert!(
            merge_list(
                list(),
                destination.clone(),
                vec!["fresh".into()],
                ids.into_iter().map(String::from).collect()
            )
            .is_err()
        );
    }
}

#[test]
fn individually_valid_edits_cannot_create_a_cycle_together() {
    let mut source = list();
    source.tasks[0].parent_id = None;
    source.tasks[1].parent_id = Some("child".into());
    source.tasks[1].updated_at = 2;
    assert!(merge(source, copy(list(), "local")).is_err());
}
