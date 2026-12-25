//! What an edit that wins over a deletion needs around it (`docs/sync.md`, "Edits That Win Over a
//! Deletion").
//!
//! Records sync one by one, so a task edited on one device while another deletes it, its project
//! or its parent comes back alone. The device that still has the rest puts it back.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::model::{Attachment, Project, Section, Task, TimeEntry, Timestamp};

/// The records of one sync run that [`revive`] looks at.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", default)]
pub struct Revival {
    /// The tasks and projects after the run.
    pub tasks: Vec<Task>,
    pub projects: Vec<Project>,
    /// Tasks that won over their own deletion in this run.
    pub returned: Vec<String>,
    /// The other records the run deleted, as this device last had them.
    pub lost: Revived,
}

/// Records to store again, or changed to stand on their own.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", default)]
pub struct Revived {
    pub projects: Vec<Project>,
    pub sections: Vec<Section>,
    pub tasks: Vec<Task>,
    pub time_entries: Vec<TimeEntry>,
    pub attachments: Vec<Attachment>,
}

/// Puts back what the tasks left after a run need: the project (with the projects above it) and
/// section of each, and the time entries and files of the tasks that came back. A task whose
/// parent stays deleted becomes a top-level task.
pub fn revive(input: Revival, now: Timestamp) -> Revived {
    let Revival {
        tasks,
        projects,
        returned,
        lost,
    } = input;
    let present: HashSet<&str> = projects.iter().map(|project| project.id.as_str()).collect();
    let mut wanted = HashSet::new();
    for task in &tasks {
        let mut next = Some(task.project_id.as_str());
        while let Some(id) = next.filter(|id| !present.contains(id)) {
            let found = lost.projects.iter().find(|project| project.id == id);
            next = found
                .filter(|project| wanted.insert(project.id.as_str()))
                .and_then(|project| project.parent_id.as_deref());
        }
    }
    let known = |id: &str| present.contains(id) || wanted.contains(id);
    let restored = lost
        .projects
        .iter()
        .filter(|project| wanted.contains(project.id.as_str()))
        .map(|project| Project {
            parent_id: project.parent_id.clone().filter(|parent| known(parent)),
            updated_at: now,
            ..project.clone()
        })
        .collect();

    let sections: HashSet<&str> = tasks
        .iter()
        .filter_map(|task| task.section_id.as_deref())
        .collect();
    let live: HashSet<&str> = tasks.iter().map(|task| task.id.as_str()).collect();
    let deleted: HashMap<_, _> = lost
        .tasks
        .iter()
        .map(|task| (task.id.as_str(), task.project_id.as_str()))
        .collect();
    let orphaned = |task: &&Task| {
        task.parent_id.as_deref().is_some_and(|parent| {
            deleted.get(parent) == Some(&task.project_id.as_str()) && !live.contains(parent)
        })
    };
    let back: HashSet<&str> = returned
        .iter()
        .map(String::as_str)
        .filter(|id| live.contains(id))
        .collect();

    Revived {
        projects: restored,
        sections: lost
            .sections
            .iter()
            .filter(|section| sections.contains(section.id.as_str()))
            .map(|section| Section {
                updated_at: now,
                ..section.clone()
            })
            .collect(),
        tasks: tasks
            .iter()
            .filter(orphaned)
            .map(|task| Task {
                parent_id: None,
                updated_at: now,
                ..task.clone()
            })
            .collect(),
        time_entries: lost
            .time_entries
            .iter()
            .filter(|entry| back.contains(entry.task_id.as_str()))
            .map(|entry| TimeEntry {
                updated_at: now,
                ..entry.clone()
            })
            .collect(),
        attachments: lost
            .attachments
            .iter()
            .filter(|attachment| back.contains(attachment.task_id.as_str()))
            .map(|attachment| Attachment {
                updated_at: now,
                ..attachment.clone()
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filter::fixtures::{project, task};

    const NOW: Timestamp = 9_000;

    fn ids(projects: &[Project]) -> Vec<&str> {
        projects.iter().map(|project| project.id.as_str()).collect()
    }

    fn child(id: &str, parent: &str) -> Project {
        project(id, id, Some(parent), 0.0)
    }

    #[test]
    fn a_task_left_without_its_project_brings_back_the_projects_above_it() {
        let revived = revive(
            Revival {
                tasks: vec![task("t", "low")],
                lost: Revived {
                    projects: vec![
                        child("low", "top"),
                        project("top", "Top", None, 0.0),
                        project("x", "X", None, 0.0),
                    ],
                    ..Revived::default()
                },
                ..Revival::default()
            },
            NOW,
        );
        assert_eq!(ids(&revived.projects), ["low", "top"]);
        assert_eq!(revived.projects[0].parent_id.as_deref(), Some("top"));
        assert!(
            revived
                .projects
                .iter()
                .all(|project| project.updated_at == NOW)
        );
        assert!(revived.tasks.is_empty());
    }

    #[test]
    fn a_project_whose_parent_is_nowhere_comes_back_at_the_top() {
        let revived = revive(
            Revival {
                tasks: vec![task("t", "low")],
                lost: Revived {
                    projects: vec![child("low", "gone")],
                    ..Revived::default()
                },
                ..Revival::default()
            },
            NOW,
        );
        assert_eq!(revived.projects[0].parent_id, None);
    }

    #[test]
    fn a_deletion_no_task_outlives_stays_a_deletion() {
        let revived = revive(
            Revival {
                tasks: vec![task("t", "kept")],
                projects: vec![project("kept", "Kept", None, 0.0)],
                lost: Revived {
                    tasks: vec![task("u", "p")],
                    projects: vec![project("p", "P", None, 0.0)],
                    ..Revived::default()
                },
                ..Revival::default()
            },
            NOW,
        );
        assert_eq!(revived, Revived::default());
    }

    #[test]
    fn a_subtask_of_a_deleted_parent_becomes_a_top_level_task() {
        let subtask = |id: &str, parent: &str| Task {
            parent_id: Some(parent.to_owned()),
            ..task(id, "p")
        };
        let revived = revive(
            Revival {
                // The parent of "waiting" may still be on its way: only a deletion counts.
                tasks: vec![subtask("orphan", "gone"), subtask("waiting", "unseen")],
                projects: vec![project("p", "P", None, 0.0)],
                lost: Revived {
                    tasks: vec![task("gone", "p")],
                    ..Revived::default()
                },
                ..Revival::default()
            },
            NOW,
        );
        assert_eq!(revived.tasks.len(), 1);
        assert_eq!(revived.tasks[0].id, "orphan");
        assert_eq!(revived.tasks[0].parent_id, None);
        assert_eq!(revived.tasks[0].updated_at, NOW);
    }

    #[test]
    fn only_a_task_that_came_back_gets_its_time_entries_again() {
        let entry = |id: &str, task: &str| TimeEntry {
            id: id.to_owned(),
            task_id: task.to_owned(),
            started_at: 1,
            ended_at: Some(2),
            paused_at: None,
            paused_ms: 0,
            note: String::new(),
            created_at: 1,
            updated_at: 1,
        };
        let revived = revive(
            Revival {
                tasks: vec![task("back", "p"), task("kept", "p")],
                projects: vec![project("p", "P", None, 0.0)],
                returned: vec!["back".to_owned()],
                // The entry of "kept" was deleted on purpose.
                lost: Revived {
                    time_entries: vec![entry("e1", "back"), entry("e2", "kept")],
                    ..Revived::default()
                },
            },
            NOW,
        );
        assert_eq!(revived.time_entries.len(), 1);
        assert_eq!(revived.time_entries[0].id, "e1");
        assert_eq!(revived.time_entries[0].updated_at, NOW);
    }
}
