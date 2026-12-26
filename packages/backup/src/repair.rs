//! Referential checks on imported data. A backup can point at rows it does not hold (a backup
//! of selected projects, or a damaged file); instead of refusing it, the import fixes each such
//! reference the way the app itself would and reports what it did.

use std::collections::{HashMap, HashSet};

use taskies_domain::model::NO_PRIORITY;
use taskies_domain::{Project, Task};

use crate::data::Data;

pub(crate) fn plural(count: usize, one: &str, many: &str) -> String {
    if count == 1 {
        format!("1 {one}")
    } else {
        format!("{count} {many}")
    }
}

/// Clears `parent` links that point at a missing row, at the row itself, or around a cycle.
/// Returns how many were cleared.
fn fix_parents<T>(
    rows: &mut [T],
    id: impl Fn(&T) -> &str,
    parent: impl Fn(&mut T) -> &mut Option<String>,
) -> usize {
    let ids: HashSet<String> = rows.iter().map(|row| id(row).to_owned()).collect();
    let mut fixed = 0;
    for row in rows.iter_mut() {
        let own = id(row).to_owned();
        let link = parent(row);
        if link
            .as_deref()
            .is_some_and(|value| value == own || !ids.contains(value))
        {
            *link = None;
            fixed += 1;
        }
    }
    // Cycles: walk up from each row; a walk that comes back to its start is cut there.
    let mut links: HashMap<String, Option<String>> = rows
        .iter_mut()
        .map(|row| (id(row).to_owned(), parent(row).clone()))
        .collect();
    for row in rows.iter_mut() {
        let start = id(row).to_owned();
        let mut current = links.get(&start).cloned().flatten();
        let mut steps = 0;
        while let Some(next) = current {
            if next == start {
                *parent(row) = None;
                links.insert(start.clone(), None);
                fixed += 1;
                break;
            }
            steps += 1;
            if steps > links.len() {
                break;
            }
            current = links.get(&next).cloned().flatten();
        }
    }
    fixed
}

/// Keeps exactly one Inbox (the first); returns its id and how many others were demoted.
fn single_inbox(projects: &mut [Project]) -> (Option<String>, usize) {
    let mut inbox = None;
    let mut demoted = 0;
    for project in projects.iter_mut().filter(|project| project.inbox) {
        if inbox.is_none() {
            inbox = Some(project.id.clone());
            project.parent_id = None;
        } else {
            project.inbox = false;
            demoted += 1;
        }
    }
    (inbox, demoted)
}

/// Moves subtasks into their top-level parent's project and section. Returns how many moved.
fn follow_parents(tasks: &mut [Task]) -> usize {
    let places: HashMap<String, (Option<String>, String, Option<String>)> = tasks
        .iter()
        .map(|task| {
            (
                task.id.clone(),
                (
                    task.parent_id.clone(),
                    task.project_id.clone(),
                    task.section_id.clone(),
                ),
            )
        })
        .collect();
    let mut moved = 0;
    for task in tasks.iter_mut() {
        let mut root = task.parent_id.as_deref();
        let mut place = None;
        while let Some(id) = root {
            let Some((parent, project, section)) = places.get(id) else {
                break;
            };
            place = Some((project.clone(), section.clone()));
            root = parent.as_deref();
        }
        if let Some((project, section)) = place
            && (task.project_id != project || task.section_id != section)
        {
            task.project_id = project;
            task.section_id = section;
            moved += 1;
        }
    }
    moved
}

/// Fixes every dangling reference in `data`, which must hold an Inbox project. Returns a
/// message per kind of fix, for the user.
pub(crate) fn repair(data: &mut Data) -> Vec<String> {
    let mut warnings = Vec::new();
    let (inbox, demoted) = single_inbox(&mut data.projects);
    let Some(inbox) = inbox else {
        return warnings;
    };
    if demoted > 0 {
        warnings.push(format!(
            "{} marked as Inbox became ordinary projects.",
            plural(demoted, "extra project", "extra projects")
        ));
    }

    let parents = fix_parents(
        &mut data.projects,
        |project| &project.id,
        |project| &mut project.parent_id,
    );
    if parents > 0 {
        warnings.push(format!(
            "{} pointed at a missing parent and became top-level projects.",
            plural(parents, "project", "projects")
        ));
    }
    let projects: HashSet<&str> = data.projects.iter().map(|p| p.id.as_str()).collect();

    let mut homeless = 0;
    for section in &mut data.sections {
        if !projects.contains(section.project_id.as_str()) {
            section.project_id.clone_from(&inbox);
            homeless += 1;
        }
    }
    if homeless > 0 {
        warnings.push(format!(
            "{} pointed at a missing project and moved to the Inbox.",
            plural(homeless, "section", "sections")
        ));
    }
    let sections: HashMap<&str, &str> = data
        .sections
        .iter()
        .map(|section| (section.id.as_str(), section.project_id.as_str()))
        .collect();
    let labels: HashSet<&str> = data.labels.iter().map(|l| l.id.as_str()).collect();

    let (mut moved, mut unsectioned, mut unlabelled, mut priorities, mut rules) = (0, 0, 0, 0, 0);
    for task in &mut data.tasks {
        if !projects.contains(task.project_id.as_str()) {
            task.project_id.clone_from(&inbox);
            moved += 1;
        }
        if let Some(section) = task.section_id.as_deref()
            && sections.get(section) != Some(&task.project_id.as_str())
        {
            task.section_id = None;
            unsectioned += 1;
        }
        let before = task.labels.len();
        task.labels.retain(|label| labels.contains(label.as_str()));
        if task.labels.len() != before {
            unlabelled += 1;
        }
        if !(1..=NO_PRIORITY).contains(&task.priority) {
            task.priority = NO_PRIORITY;
            priorities += 1;
        }
        let broken = task
            .recurrence
            .as_ref()
            .is_some_and(|recurrence| recurrence.parse().is_err() || task.due.is_none());
        if broken {
            task.recurrence = None;
            rules += 1;
        }
    }
    let orphans = fix_parents(&mut data.tasks, |task| &task.id, |task| &mut task.parent_id);
    let followed = follow_parents(&mut data.tasks);
    let tasks: HashSet<&str> = data.tasks.iter().map(|task| task.id.as_str()).collect();
    let files = data.attachments.len();
    data.attachments
        .retain(|attachment| tasks.contains(attachment.task_id.as_str()));
    let unattached = files - data.attachments.len();

    let notes = [
        (
            moved,
            "task",
            "tasks",
            "pointed at a missing project and moved to the Inbox",
        ),
        (
            unsectioned,
            "task",
            "tasks",
            "pointed at a missing section and left it",
        ),
        (
            unlabelled,
            "task",
            "tasks",
            "lost labels that are not in the backup",
        ),
        (
            priorities,
            "task",
            "tasks",
            "had an unknown priority and now have none",
        ),
        (
            rules,
            "task",
            "tasks",
            "had a repeat rule that could not be read and no longer repeat",
        ),
        (
            orphans,
            "subtask",
            "subtasks",
            "pointed at a missing parent and became tasks",
        ),
        (
            followed,
            "subtask",
            "subtasks",
            "moved to their parent's project or section",
        ),
        (
            unattached,
            "attachment",
            "attachments",
            "pointed at a missing task and stayed out of the import",
        ),
    ];
    for (count, one, many, what) in notes {
        if count > 0 {
            warnings.push(format!("{} {what}.", plural(count, one, many)));
        }
    }
    warnings
}
