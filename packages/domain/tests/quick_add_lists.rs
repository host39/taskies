use jiff::civil::{date, time};
use taskies_domain::defaults::Catalog;
use taskies_domain::quickadd::{Options, QuickAdd, parse};
use taskies_domain::{Project, Section};

fn list(id: &str, name: &str) -> Project {
    let mut project = Project::inbox(id.to_owned(), 1);
    name.clone_into(&mut project.name);
    project.inbox = false;
    project
}

fn section(id: &str, project: &str, name: &str) -> Section {
    Section {
        source_id: None,
        id: id.to_owned(),
        project_id: project.to_owned(),
        name: name.to_owned(),
        order: 0.0,
        created_at: 1,
        updated_at: 1,
    }
}

fn read(text: &str, projects: &[Project], sections: &[Section], open: Option<&str>) -> QuickAdd {
    parse(
        text,
        Catalog {
            projects,
            sections,
            labels: &[],
        },
        &Options {
            today: date(2026, 12, 4),
            now: time(12, 0, 0, 0),
            project_id: open,
            ignore: &[],
            joined_projects: &["shared".to_owned(), "shared-team".to_owned()],
        },
    )
}

#[test]
fn prefers_the_owned_project_at_the_same_length() {
    let projects = [
        list("shared", "Work"),
        list("shared-team", "Work Team"),
        list("own", "WORK"),
    ];
    let task = read("Ask for a raise #Work", &projects, &[], None);
    assert_eq!(task.fields.project_id.as_deref(), Some("own"));
    assert_eq!(task.fields.title.as_deref(), Some("Ask for a raise"));
    let task = read("Prepare slides #Work Team", &projects, &[], None);
    assert_eq!(task.fields.project_id.as_deref(), Some("shared-team"));
}

#[test]
fn searches_sections_of_a_shared_project_only_when_it_is_open_or_named() {
    let projects = [list("shared", "Groceries"), list("own", "Work")];
    let sections = [
        section("login", "shared", "login"),
        section("own-next", "own", "Next"),
    ];
    let text = "Fix the /login page before the audit";
    let task = read(text, &projects, &sections, None);
    assert_eq!(task.fields.project_id, None);
    assert_eq!(task.fields.section_id, None);
    assert_eq!(task.fields.title.as_deref(), Some(text));
    let task = read(text, &projects, &sections, Some("shared"));
    assert_eq!(task.fields.section_id.as_deref(), Some("login"));
    let task = read("Fix /login #Groceries", &projects, &sections, None);
    assert_eq!(task.fields.project_id.as_deref(), Some("shared"));
    assert_eq!(task.fields.section_id.as_deref(), Some("login"));
    let task = read("Fix /Next", &projects, &sections, None);
    assert_eq!(task.fields.project_id.as_deref(), Some("own"));
    assert_eq!(task.fields.section_id.as_deref(), Some("own-next"));
}

#[test]
fn returns_unresolved_project_choices_and_keeps_the_typed_name() {
    let projects = [
        list("shared", "Work Today"),
        list("own", "Work Today"),
        list("other", "Work Today"),
    ];
    let text = "Fix defects #Work Today";
    let task = read(text, &projects, &[], None);
    assert_eq!(task.project_choices, ["own", "other"]);
    assert_eq!(task.fields.title.as_deref(), Some(text));
    assert_eq!(task.fields.due, None);
    assert_eq!(task.fields.project_id, None);
    let task = read(text, &projects, &[], Some("other"));
    assert!(task.project_choices.is_empty());
    assert_eq!(task.fields.project_id.as_deref(), Some("other"));
    assert_eq!(task.fields.title.as_deref(), Some("Fix defects"));
}

#[test]
fn returns_project_choices_for_sections_in_different_owned_lists() {
    let projects = [list("own", "Work"), list("other", "Home")];
    let sections = [
        section("own-next", "own", "Next"),
        section("other-next", "other", "Next"),
    ];
    let task = read("Fix /Next", &projects, &sections, None);
    assert_eq!(task.project_choices, ["own", "other"]);
    assert_eq!(task.fields.title.as_deref(), Some("Fix /Next"));
    assert_eq!(task.fields.section_id, None);
}
