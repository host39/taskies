use taskies_domain::sync::{Revival, Revived, revive};
use taskies_domain::tree::{Placement, place, subtree};
use taskies_domain::{NewTask, Task};

fn task(id: &str, list: &str, parent: Option<&str>) -> Task {
    NewTask {
        project_id: list.to_owned(),
        parent_id: parent.map(str::to_owned),
        title: id.to_owned(),
        ..NewTask::default()
    }
    .create(id.to_owned(), 1)
    .expect("valid task")
}

#[test]
fn moving_and_deleting_a_task_only_include_children_in_its_list() {
    let tasks = [
        task("root", "work", None),
        task("child", "work", Some("root")),
        task("other", "personal", Some("root")),
    ];
    let destination = Placement {
        project_id: "archived".to_owned(),
        ..Placement::default()
    };
    let moved = place(&tasks, "root", destination, 2).expect("valid move");
    assert_eq!(subtree(&tasks, "root"), ["root", "child"]);
    assert_eq!(
        moved
            .iter()
            .map(|task| task.id.as_str())
            .collect::<Vec<_>>(),
        ["root", "child"]
    );
}

#[test]
fn deletion_repairs_only_tasks_in_the_parents_list() {
    let result = revive(
        Revival {
            tasks: vec![
                task("work-child", "work", Some("root")),
                task("personal-child", "personal", Some("root")),
            ],
            lost: Revived {
                tasks: vec![task("root", "work", None)],
                ..Revived::default()
            },
            ..Revival::default()
        },
        2,
    );
    assert_eq!(result.tasks.len(), 1);
    assert_eq!(result.tasks[0].id, "work-child");
    assert!(result.tasks[0].parent_id.is_none());
}
