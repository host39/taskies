//! Rules that involve more than one task: subtasks, moving, completing a parent, and ordering.
//!
//! Each function takes the current tasks and returns the tasks it changed, so a caller stores
//! exactly those in one transaction.

use std::collections::{HashMap, HashSet};

use jiff::civil::DateTime;
use serde::{Deserialize, Serialize};

use crate::error::DomainError;
use crate::model::{Due, Project, Task, Timestamp};

/// The deepest a subtask may be nested: a task, its subtask, and two more levels.
pub const MAX_DEPTH: usize = 4;

/// Where to put a task.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub project_id: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub section_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub parent_id: Option<String>,
    /// New position; absent keeps the current one.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub order: Option<f64>,
}

fn index(tasks: &[Task]) -> HashMap<&str, &Task> {
    tasks.iter().map(|task| (task.id.as_str(), task)).collect()
}

/// Children by parent id, within the parent's list.
fn children(tasks: &[Task]) -> HashMap<&str, Vec<&Task>> {
    let by_id = index(tasks);
    let mut map: HashMap<&str, Vec<&Task>> = HashMap::new();
    for task in tasks {
        if let Some(parent) = task.parent_id.as_deref()
            && by_id
                .get(parent)
                .is_some_and(|parent| parent.project_id == task.project_id)
        {
            map.entry(parent).or_default().push(task);
        }
    }
    map
}

/// Ids of a task's subtasks at every level, parents before children. Excludes `id` itself.
pub fn descendants(tasks: &[Task], id: &str) -> Vec<String> {
    let children = children(tasks);
    let mut found = Vec::new();
    let mut stack = vec![id];
    let mut seen = HashSet::from([id]);
    while let Some(current) = stack.pop() {
        for child in children.get(current).into_iter().flatten() {
            if seen.insert(child.id.as_str()) {
                found.push(child.id.clone());
                stack.push(child.id.as_str());
            }
        }
    }
    found
}

/// Number of levels from the task down to its deepest subtask (1 for a task without subtasks).
fn height(tasks: &[Task], id: &str) -> usize {
    fn walk(children: &HashMap<&str, Vec<&Task>>, id: &str, guard: usize) -> usize {
        if guard > MAX_DEPTH * 4 {
            return guard;
        }
        1 + children
            .get(id)
            .into_iter()
            .flatten()
            .map(|child| walk(children, &child.id, guard + 1))
            .max()
            .unwrap_or(0)
    }
    walk(&children(tasks), id, 0)
}

fn parent_in_list<'a>(tasks: &HashMap<&str, &'a Task>, task: &Task) -> Option<&'a Task> {
    let parent = tasks.get(task.parent_id.as_deref()?)?;
    (parent.project_id == task.project_id).then_some(*parent)
}

/// Level of a task counted from the top (1 for a top-level task).
fn depth(tasks: &HashMap<&str, &Task>, id: &str) -> usize {
    let mut level = 1;
    let mut current = tasks.get(id).copied();
    while let Some(parent) = current.and_then(|task| parent_in_list(tasks, task)) {
        level += 1;
        if level > MAX_DEPTH * 4 {
            break;
        }
        current = Some(parent);
    }
    level
}

/// Moves a task, with its subtasks, to a project, section and parent. Subtasks always follow
/// their parent's project and section. Returns every changed task.
pub fn place(
    tasks: &[Task],
    id: &str,
    target: Placement,
    now: Timestamp,
) -> Result<Vec<Task>, DomainError> {
    let by_id = index(tasks);
    let task = by_id
        .get(id)
        .ok_or_else(|| DomainError::invalid("id", "this task no longer exists"))?;
    crate::commands::check_project(&target.project_id)?;

    let mut project_id = target.project_id;
    let mut section_id = target.section_id;
    if let Some(parent_id) = target.parent_id.as_deref() {
        let parent = by_id
            .get(parent_id)
            .ok_or_else(|| DomainError::invalid("parentId", "the parent task no longer exists"))?;
        if parent_id == id || descendants(tasks, id).iter().any(|d| d == parent_id) {
            return Err(DomainError::invalid(
                "parentId",
                "a task cannot become a subtask of itself or of its own subtasks",
            ));
        }
        if depth(&by_id, parent_id) + height(tasks, id) > MAX_DEPTH {
            return Err(DomainError::invalid(
                "parentId",
                format!("subtasks can be nested at most {MAX_DEPTH} levels deep"),
            ));
        }
        project_id.clone_from(&parent.project_id);
        section_id.clone_from(&parent.section_id);
    }

    let mut moved = (*task).clone();
    moved.project_id.clone_from(&project_id);
    moved.section_id.clone_from(&section_id);
    moved.parent_id = target.parent_id;
    if let Some(order) = target.order {
        moved.order = order;
    }
    moved.updated_at = now;

    let mut changed = vec![moved];
    for child_id in descendants(tasks, id) {
        if let Some(child) = by_id.get(child_id.as_str())
            && (child.project_id != project_id || child.section_id != section_id)
        {
            let mut child = (*child).clone();
            child.project_id.clone_from(&project_id);
            child.section_id.clone_from(&section_id);
            child.updated_at = now;
            changed.push(child);
        }
    }
    Ok(changed)
}

/// Places a task directly beside a neighbor, renumbering siblings if the gap is exhausted.
pub fn place_near(
    tasks: &[Task],
    id: &str,
    neighbor: &str,
    after: bool,
    now: Timestamp,
) -> Result<Vec<Task>, DomainError> {
    let target = tasks
        .iter()
        .find(|task| task.id == neighbor && task.id != id)
        .ok_or_else(|| DomainError::invalid("target", "choose another task to move beside"))?;
    let mut siblings: Vec<_> = tasks
        .iter()
        .filter(|task| {
            task.id != id
                && task.project_id == target.project_id
                && task.section_id == target.section_id
                && task.parent_id == target.parent_id
        })
        .collect();
    let by_order = |a: &Task, b: &Task| a.order.total_cmp(&b.order).then_with(|| a.id.cmp(&b.id));
    siblings.sort_by(|a, b| by_order(a, b));
    let position = siblings.partition_point(|task| {
        let rank = by_order(task, target);
        rank.is_lt() || (after && rank.is_eq())
    });
    let before = position.checked_sub(1).map(|index| siblings[index].order);
    let next = siblings.get(position).map(|task| task.order);
    let order = order_between(before, next);
    let has_gap = order.is_finite()
        && before.is_none_or(|left| left < order)
        && next.is_none_or(|right| order < right);
    let mut changed = place(
        tasks,
        id,
        Placement {
            project_id: target.project_id.clone(),
            section_id: target.section_id.clone(),
            parent_id: target.parent_id.clone(),
            order: Some(if has_gap { order } else { position as f64 }),
        },
        now,
    )?;
    if !has_gap {
        for (index, task) in siblings.into_iter().enumerate() {
            let order = (index + usize::from(index >= position)) as f64;
            if task.order != order {
                let mut task = task.clone();
                task.order = order;
                task.updated_at = now;
                changed.push(task);
            }
        }
    }
    Ok(changed)
}

/// What completing a task changed.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    /// Every changed task, the completed one first.
    pub changed: Vec<Task>,
    /// The new due date when the task repeated instead of completing, so the UI can say
    /// "Rescheduled to ..." and offer Undo.
    pub rescheduled: Option<Due>,
}

/// Ids of the subtasks, at every level, that keep a task from being completed: the open ones
/// that do not repeat. An open recurring subtask never completes (it only moves to its next
/// date), so it does not block its parent.
pub fn blockers(tasks: &[Task], id: &str) -> Vec<String> {
    let by_id = index(tasks);
    descendants(tasks, id)
        .into_iter()
        .filter(|child| {
            by_id
                .get(child.as_str())
                .is_some_and(|task| !task.is_completed() && task.recurrence.is_none())
        })
        .collect()
}

/// Fails when an open task still has open subtasks, naming them so a person or an AI client
/// can finish them first.
fn check_blockers(tasks: &[Task], task: &Task) -> Result<(), DomainError> {
    if task.is_completed() {
        return Ok(());
    }
    let open = blockers(tasks, &task.id);
    if open.is_empty() {
        return Ok(());
    }
    let by_id = index(tasks);
    let titles: Vec<String> = open
        .iter()
        .filter_map(|id| by_id.get(id.as_str()))
        .map(|task| format!("\"{}\"", task.title))
        .collect();
    let count = match open.len() {
        1 => "1 subtask is still open, finish it first".to_owned(),
        n => format!("{n} subtasks are still open, finish them first"),
    };
    Err(DomainError::invalid(
        "subtasks",
        format!("{count}: {}", titles.join(", ")),
    ))
}

/// Completes a task at `now` (UTC) and `local` (the user's wall clock, for repeats after
/// completion). A task with open subtasks that do not repeat (see [`blockers`]) cannot be
/// completed, nor moved to its next date: finish the subtasks first.
///
/// A recurring task is never completed: it moves to its next date and stays open,
/// its subtasks are reopened for the next occurrence, and recurring subtasks move to their own
/// next dates. When its series has ended (`COUNT` reached or past `UNTIL`) it completes like
/// any other task. Open recurring subtasks of a task that does not repeat are completed with it.
pub fn complete(
    tasks: &[Task],
    id: &str,
    now: Timestamp,
    local: DateTime,
) -> Result<Completion, DomainError> {
    let task = tasks
        .iter()
        .find(|task| task.id == id)
        .ok_or_else(|| DomainError::invalid("id", "this task no longer exists"))?;
    check_blockers(tasks, task)?;
    complete_all(tasks, id, now, local)
}

/// Completes a task together with its open subtasks, the "Complete all" of a parent that
/// [`blockers`] hold back. It changes what [`complete`] would once every subtask were done: a
/// task that does not repeat completes with all its subtasks, and a recurring one moves to its
/// next date with its subtasks open again for the next occurrence. One call, so one undo step.
pub fn complete_all(
    tasks: &[Task],
    id: &str,
    now: Timestamp,
    local: DateTime,
) -> Result<Completion, DomainError> {
    let by_id = index(tasks);
    let task = by_id
        .get(id)
        .ok_or_else(|| DomainError::invalid("id", "this task no longer exists"))?;
    let rolled = if task.is_completed() {
        None
    } else {
        task.roll(now, local)
    };
    if let Some(rolled) = rolled {
        let rescheduled = rolled.due;
        let mut changed = vec![rolled];
        for child_id in descendants(tasks, id) {
            let Some(child) = by_id.get(child_id.as_str()) else {
                continue;
            };
            if child.is_completed() {
                let mut open = (*child).clone();
                open.reopen(now);
                changed.push(open);
            } else if let Some(next) = child.roll(now, local) {
                changed.push(next);
            }
        }
        return Ok(Completion {
            changed,
            rescheduled,
        });
    }
    let mut changed = Vec::new();
    for target in std::iter::once(task.id.clone()).chain(descendants(tasks, id)) {
        if let Some(found) = by_id.get(target.as_str())
            && !found.is_completed()
        {
            let mut done = (*found).clone();
            done.complete(now);
            changed.push(done);
        }
    }
    Ok(Completion {
        changed,
        rescheduled: None,
    })
}

/// Completes a recurring task for good: its recurrence is removed, then it completes like a
/// one-off task. Open subtasks that do not repeat block it, as in [`complete`].
pub fn complete_forever(
    tasks: &[Task],
    id: &str,
    now: Timestamp,
    local: DateTime,
) -> Result<Completion, DomainError> {
    if let Some(task) = tasks.iter().find(|task| task.id == id) {
        check_blockers(tasks, task)?;
    }
    let mut tasks = tasks.to_vec();
    let task = tasks
        .iter_mut()
        .find(|task| task.id == id)
        .ok_or_else(|| DomainError::invalid("id", "this task no longer exists"))?;
    task.recurrence = None;
    task.updated_at = now;
    let stopped = task.clone();
    let mut completion = complete(&tasks, id, now, local)?;
    if !completion.changed.iter().any(|changed| changed.id == id) {
        completion.changed.insert(0, stopped);
    }
    Ok(completion)
}

/// Reopens a task, and any completed parents above it so the subtask is visible again.
pub fn reopen(tasks: &[Task], id: &str, now: Timestamp) -> Result<Vec<Task>, DomainError> {
    let by_id = index(tasks);
    let mut current = Some(
        *by_id
            .get(id)
            .ok_or_else(|| DomainError::invalid("id", "this task no longer exists"))?,
    );
    let mut changed = Vec::new();
    let mut guard = 0;
    while let Some(task) = current {
        if task.is_completed() {
            let mut open = task.clone();
            open.reopen(now);
            changed.push(open);
        }
        guard += 1;
        if guard > MAX_DEPTH * 4 {
            break;
        }
        current = parent_in_list(&by_id, task);
    }
    Ok(changed)
}

/// Ids to delete with a task: the task and all its subtasks.
pub fn subtree(tasks: &[Task], id: &str) -> Vec<String> {
    std::iter::once(id.to_owned())
        .chain(descendants(tasks, id))
        .collect()
}

/// Ids of the projects inside a project at every level, excluding `id` itself.
pub fn subprojects(projects: &[Project], id: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut stack = vec![id.to_owned()];
    while let Some(current) = stack.pop() {
        for project in projects {
            if project.parent_id.as_deref() == Some(current.as_str())
                && !found.contains(&project.id)
                && project.id != id
            {
                found.push(project.id.clone());
                stack.push(project.id.clone());
            }
        }
    }
    found
}

/// Checks that giving project `id` the parent `parent_id` creates no cycle.
pub fn check_project(projects: &[Project], id: &str, parent_id: &str) -> Result<(), DomainError> {
    if parent_id == id || subprojects(projects, id).iter().any(|p| p == parent_id) {
        return Err(DomainError::invalid(
            "parentId",
            "a project cannot be inside itself or its own sub-projects",
        ));
    }
    Ok(())
}

/// An order value between two neighbours, for drag and drop. `None` means the list's start or
/// end.
pub fn order_between(before: Option<f64>, after: Option<f64>) -> f64 {
    match (before, after) {
        (Some(a), Some(b)) => f64::midpoint(a, b),
        (Some(a), None) => a + 1.0,
        (None, Some(b)) => b - 1.0,
        (None, None) => 0.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::NewTask;

    fn task(id: &str, parent: Option<&str>) -> Task {
        NewTask {
            project_id: "inbox".to_owned(),
            parent_id: parent.map(str::to_owned),
            title: id.to_owned(),
            ..NewTask::default()
        }
        .create(id.to_owned(), 1)
        .expect("valid")
    }

    fn tree() -> Vec<Task> {
        vec![
            task("a", None),
            task("b", Some("a")),
            task("c", Some("b")),
            task("d", None),
        ]
    }

    #[test]
    fn finds_descendants_parents_first() {
        assert_eq!(descendants(&tree(), "a"), ["b", "c"]);
        assert!(descendants(&tree(), "d").is_empty());
    }

    #[test]
    fn moving_a_parent_moves_its_subtasks() {
        let target = Placement {
            project_id: "work".to_owned(),
            section_id: Some("s1".to_owned()),
            ..Placement::default()
        };
        let changed = place(&tree(), "a", target, 5).expect("valid");
        let ids: Vec<_> = changed.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["a", "b", "c"]);
        assert!(
            changed
                .iter()
                .all(|t| t.project_id == "work" && t.section_id.as_deref() == Some("s1"))
        );
        assert_eq!(changed[1].parent_id.as_deref(), Some("a"));
    }

    #[test]
    fn a_subtask_takes_its_parents_project() {
        let mut tasks = tree();
        tasks[3].project_id = "work".to_owned();
        let target = Placement {
            project_id: "ignored".to_owned(),
            parent_id: Some("d".to_owned()),
            ..Placement::default()
        };
        let changed = place(&tasks, "a", target, 5).expect("valid");
        assert!(changed.iter().all(|t| t.project_id == "work"));
    }

    #[test]
    fn rejects_cycles() {
        let target = Placement {
            project_id: "inbox".to_owned(),
            parent_id: Some("c".to_owned()),
            ..Placement::default()
        };
        assert!(place(&tree(), "a", target, 5).is_err());
    }

    #[test]
    fn rejects_nesting_past_the_limit() {
        let mut tasks = tree();
        tasks.push(task("e", Some("c")));
        let target = Placement {
            project_id: "inbox".to_owned(),
            parent_id: Some("e".to_owned()),
            ..Placement::default()
        };
        // d would be level 5.
        assert!(place(&tasks, "d", target, 5).is_err());
    }

    fn local() -> DateTime {
        jiff::civil::date(2026, 12, 4).at(9, 0, 0, 0)
    }

    fn daily() -> Option<crate::model::Recurrence> {
        Some(crate::model::Recurrence::new("FREQ=DAILY", false).expect("valid"))
    }

    #[test]
    fn a_parent_with_an_open_subtask_cannot_be_completed() {
        let mut tasks = tree();
        tasks[2].complete(2);
        let error = complete(&tasks, "a", 5, local()).expect_err("blocked");
        assert_eq!(
            error.to_string(),
            "subtasks: 1 subtask is still open, finish it first: \"b\""
        );
        assert!(complete_forever(&tasks, "a", 5, local()).is_err());
    }

    #[test]
    fn an_open_grandchild_blocks_the_top_task() {
        let mut tasks = tree();
        tasks[1].complete(2);
        assert!(complete(&tasks, "a", 5, local()).is_err());
        assert_eq!(blockers(&tasks, "a"), ["c"]);
        // b itself is completed already, so completing it again changes nothing.
        assert!(complete(&tasks, "b", 5, local()).is_ok());
    }

    #[test]
    fn a_parent_completes_once_its_subtasks_are_done() {
        let mut tasks = tree();
        tasks[1].complete(2);
        tasks[2].complete(2);
        let changed = complete(&tasks, "a", 5, local()).expect("valid").changed;
        let ids: Vec<_> = changed.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["a"]);
        assert_eq!(changed[0].completed_at, Some(5));
    }

    #[test]
    fn a_recurring_parent_with_open_subtasks_does_not_roll() {
        let mut tasks = tree();
        tasks[0].due = Some(Due::day(jiff::civil::date(2026, 12, 4)));
        tasks[0].recurrence = daily();
        tasks[2].complete(2);
        assert!(complete(&tasks, "a", 5, local()).is_err());
        tasks[1].complete(2);
        let completion = complete(&tasks, "a", 5, local()).expect("valid");
        assert!(completion.rescheduled.is_some());
        // The subtasks reopen for the next occurrence.
        assert!(completion.changed.iter().all(|t| t.completed_at.is_none()));
    }

    #[test]
    fn open_recurring_subtasks_do_not_block() {
        let mut tasks = tree();
        tasks[1].due = Some(Due::day(jiff::civil::date(2026, 12, 4)));
        tasks[1].recurrence = daily();
        tasks[2].complete(2);
        assert!(blockers(&tasks, "a").is_empty());
        let changed = complete(&tasks, "a", 5, local()).expect("valid").changed;
        let ids: Vec<_> = changed.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
        assert!(changed.iter().all(|t| t.completed_at == Some(5)));
    }

    #[test]
    fn complete_all_completes_the_open_subtasks_with_the_parent() {
        let mut tasks = tree();
        tasks[2].complete(2);
        let changed = complete_all(&tasks, "a", 5, local())
            .expect("valid")
            .changed;
        let ids: Vec<_> = changed.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
        assert!(changed.iter().all(|t| t.completed_at == Some(5)));
    }

    #[test]
    fn complete_all_rolls_a_recurring_parent_and_reopens_its_subtasks() {
        let mut tasks = tree();
        tasks[0].due = Some(Due::day(jiff::civil::date(2026, 12, 4)));
        tasks[0].recurrence = daily();
        tasks[2].complete(2);
        let completion = complete_all(&tasks, "a", 5, local()).expect("valid");
        assert_eq!(
            completion.rescheduled,
            Some(Due::day(jiff::civil::date(2026, 12, 5)))
        );
        let ids: Vec<_> = completion.changed.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["a", "c"]);
        assert!(completion.changed.iter().all(|t| t.completed_at.is_none()));
    }

    #[test]
    fn complete_all_needs_the_task() {
        assert!(complete_all(&tree(), "missing", 5, local()).is_err());
    }

    #[test]
    fn reopening_a_subtask_reopens_completed_parents() {
        let mut tasks = tree();
        for task in &mut tasks {
            task.complete(2);
        }
        let changed = reopen(&tasks, "c", 5).expect("valid");
        let ids: Vec<_> = changed.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["c", "b", "a"]);
    }

    #[test]
    fn orders_between_neighbours() {
        assert!((order_between(Some(1.0), Some(2.0)) - 1.5).abs() < f64::EPSILON);
        assert!((order_between(None, Some(0.0)) + 1.0).abs() < f64::EPSILON);
        assert!((order_between(Some(3.0), None) - 4.0).abs() < f64::EPSILON);
    }

    #[test]
    fn project_cycles_are_rejected() {
        let mut child = crate::commands::NewProject {
            name: "Child".to_owned(),
            parent_id: Some("p".to_owned()),
            ..crate::commands::NewProject::default()
        }
        .create("c".to_owned(), 1)
        .expect("valid");
        let parent = crate::commands::NewProject {
            name: "Parent".to_owned(),
            ..crate::commands::NewProject::default()
        }
        .create("p".to_owned(), 1)
        .expect("valid");
        child.order = 1.0;
        let projects = vec![parent, child];
        assert!(check_project(&projects, "p", "c").is_err());
        assert!(check_project(&projects, "c", "p").is_ok());
    }
}
