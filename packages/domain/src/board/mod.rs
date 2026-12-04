//! Boards (issue #16): a view's tasks as columns of cards, and what moving a card does.
//!
//! A board shows the tasks a view already selected and sorted (`crate::filter`), so lists,
//! boards and calendars agree. `columns` splits them by section, priority, label or due date;
//! `place` turns a card dropped in another column into the task change; `prefill` is what a task
//! added at the bottom of a column starts with.
//!
//! Rules:
//!
//! - Every column of the kind is shown, empty or not, in a fixed order, with the column for tasks
//!   without a value ("No section", "No priority", "No label", "No date").
//! - A subtask whose parent is also on the board rides on its parent's card; one whose parent is
//!   not (a label board) gets its own card.
//! - A recurring task has one card, on its current due date (Tasks.org).
//! - A task with several labels has a card in each label's column.
//! - Due columns: `overdue` (before today), `today`, `this-week` (after today through the week's
//!   last day), `later`, `no-date`. Dropping a card on overdue or today makes it due today; on
//!   this week, tomorrow (or keeps its date when it is already this week); on later, the first day
//!   of next week; on no date, clears the due date (which stops a repeat). Times are kept.

#[cfg(test)]
mod tests;

use std::collections::HashSet;

use jiff::civil::{Date, Weekday};
use serde::{Deserialize, Serialize};

use crate::commands::TaskPatch;
use crate::defaults::Context;
use crate::error::DomainError;
use crate::model::{Columns, Due, Label, NO_PRIORITY, Section, Task, Timestamp};
use crate::tree::Placement;

/// The key of the column for tasks without a section or label.
pub const NONE: &str = "none";
pub const OVERDUE: &str = "overdue";
pub const TODAY: &str = "today";
pub const THIS_WEEK: &str = "this-week";
pub const LATER: &str = "later";
pub const NO_DATE: &str = "no-date";

/// A column of cards. `key` is stable (a fixed word or an id); `title` is for display.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub key: String,
    pub title: String,
    /// How many cards the column holds.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub count: usize,
    /// Task ids, in the view's order.
    pub ids: Vec<String>,
}

/// What a board needs besides the tasks.
#[derive(Clone, Copy, Debug)]
pub struct Scope<'a> {
    /// The user's local date.
    pub today: Date,
    /// The first day of the user's week.
    pub week_start: Weekday,
    /// The project's sections (section boards); any order.
    pub sections: &'a [Section],
    /// Every label (label boards); any order.
    pub labels: &'a [Label],
}

impl Scope<'_> {
    /// The last day of the current week.
    pub fn week_end(&self) -> Date {
        let into = i64::from(
            (self.today.weekday().to_monday_zero_offset()
                - self.week_start.to_monday_zero_offset())
            .rem_euclid(7),
        );
        crate::defaults::plus(self.today, 6 - into)
    }

    fn sections(&self) -> Vec<&Section> {
        let mut sorted: Vec<&Section> = self.sections.iter().collect();
        sorted.sort_by(|a, b| a.order.total_cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
        sorted
    }

    fn labels(&self) -> Vec<&Label> {
        let mut sorted: Vec<&Label> = self.labels.iter().collect();
        sorted.sort_by(|a, b| a.order.total_cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
        sorted
    }
}

/// The due column a date falls in.
pub fn bucket(due: Option<Due>, scope: &Scope) -> &'static str {
    match due {
        None => NO_DATE,
        Some(due) if due.date < scope.today => OVERDUE,
        Some(due) if due.date == scope.today => TODAY,
        Some(due) if due.date <= scope.week_end() => THIS_WEEK,
        Some(_) => LATER,
    }
}

fn empty(key: &str, title: &str) -> Column {
    Column {
        key: key.to_owned(),
        title: title.to_owned(),
        count: 0,
        ids: Vec::new(),
    }
}

fn priority_title(level: u8) -> String {
    if level == NO_PRIORITY {
        "No priority".to_owned()
    } else {
        format!("Priority {level}")
    }
}

/// The columns of a board, empty ones included, before any card is placed.
fn frame(by: Columns, scope: &Scope) -> Vec<Column> {
    match by {
        Columns::Section => std::iter::once(empty(NONE, "No section"))
            .chain(
                scope
                    .sections()
                    .into_iter()
                    .map(|section| empty(&section.id, &section.name)),
            )
            .collect(),
        Columns::Priority => (1..=NO_PRIORITY)
            .map(|level| empty(&format!("p{level}"), &priority_title(level)))
            .collect(),
        Columns::Label => scope
            .labels()
            .into_iter()
            .map(|label| empty(&label.id, &label.name))
            .chain(std::iter::once(empty(NONE, "No label")))
            .collect(),
        Columns::Due => vec![
            empty(OVERDUE, "Overdue"),
            empty(TODAY, "Today"),
            empty(THIS_WEEK, "This week"),
            empty(LATER, "Later"),
            empty(NO_DATE, "No date"),
        ],
    }
}

/// The keys of the columns a task's card is in.
fn keys(task: &Task, by: Columns, known: &HashSet<&str>, scope: &Scope) -> Vec<String> {
    match by {
        Columns::Section => vec![
            task.section_id
                .as_deref()
                .filter(|id| known.contains(id))
                .unwrap_or(NONE)
                .to_owned(),
        ],
        Columns::Priority => vec![format!("p{}", task.priority.clamp(1, NO_PRIORITY))],
        Columns::Label => {
            let mut found: Vec<String> = Vec::new();
            for id in &task.labels {
                if known.contains(id.as_str()) && !found.contains(id) {
                    found.push(id.clone());
                }
            }
            if found.is_empty() {
                found.push(NONE.to_owned());
            }
            found
        }
        Columns::Due => vec![bucket(task.due, scope).to_owned()],
    }
}

/// Splits tasks, already selected and sorted for the view, into the board's columns. Each column
/// keeps the tasks' order.
pub fn columns(tasks: &[&Task], by: Columns, scope: &Scope) -> Vec<Column> {
    let mut columns = frame(by, scope);
    let known: HashSet<&str> = match by {
        Columns::Section => scope.sections.iter().map(|s| s.id.as_str()).collect(),
        Columns::Label => scope.labels.iter().map(|l| l.id.as_str()).collect(),
        _ => HashSet::new(),
    };
    let shown: HashSet<&str> = tasks.iter().map(|task| task.id.as_str()).collect();
    let mut placed: HashSet<&str> = HashSet::new();
    for task in tasks {
        let rides = task
            .parent_id
            .as_deref()
            .is_some_and(|parent| shown.contains(parent));
        if rides || !placed.insert(task.id.as_str()) {
            continue;
        }
        for key in keys(task, by, &known, scope) {
            if let Some(column) = columns.iter_mut().find(|column| column.key == key) {
                column.ids.push(task.id.clone());
            }
        }
    }
    for column in &mut columns {
        column.count = column.ids.len();
    }
    columns
}

/// A card dropped on a board: from which column to which, and its new position.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Move {
    pub id: String,
    /// The column the card was dragged from.
    pub from: String,
    /// The column it was dropped on (the same one to reorder).
    pub to: String,
    /// The new manual position; absent keeps the current one.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub order: Option<f64>,
}

fn priority(key: &str) -> Result<u8, DomainError> {
    key.strip_prefix('p')
        .and_then(|level| level.parse::<u8>().ok())
        .filter(|level| (1..=NO_PRIORITY).contains(level))
        .ok_or_else(|| DomainError::invalid("to", "this priority column does not exist"))
}

/// The due date a task gets in a due column, keeping its time.
pub fn due(key: &str, current: Option<Due>, scope: &Scope) -> Result<Option<Due>, DomainError> {
    let time = current.and_then(|due| due.time);
    let on = |date: Date| Some(Due { date, time });
    if current.is_some() && bucket(current, scope) == key && key != OVERDUE {
        return Ok(current);
    }
    match key {
        OVERDUE | TODAY => Ok(on(scope.today)),
        THIS_WEEK => {
            let tomorrow = crate::defaults::plus(scope.today, 1);
            if tomorrow > scope.week_end() {
                Err(DomainError::invalid(
                    "to",
                    "there are no days left this week; pick Later instead",
                ))
            } else {
                Ok(on(tomorrow))
            }
        }
        LATER => Ok(on(crate::defaults::plus(scope.week_end(), 1))),
        NO_DATE => Ok(None),
        _ => Err(DomainError::invalid(
            "to",
            "this date column does not exist",
        )),
    }
}

/// The labels after a card moves from label column `from` to `to`: `from` is replaced by `to`;
/// "No label" clears them all.
fn relabel(labels: &[String], from: &str, to: &str) -> Vec<String> {
    if to == NONE {
        return Vec::new();
    }
    let mut next: Vec<String> = labels
        .iter()
        .filter(|label| label.as_str() != from)
        .cloned()
        .collect();
    if !next.iter().any(|label| label == to) {
        next.push(to.to_owned());
    }
    next
}

/// What moving a card does to its task: a new section, priority, label or due date, and a new
/// position. Returns every changed task (a section move takes the subtasks along).
pub fn place(
    tasks: &[Task],
    by: Columns,
    step: &Move,
    scope: &Scope,
    now: Timestamp,
) -> Result<Vec<Task>, DomainError> {
    let task = tasks
        .iter()
        .find(|task| task.id == step.id)
        .ok_or_else(|| DomainError::invalid("id", "this task no longer exists"))?;
    let moved = step.from != step.to;
    let mut patch = TaskPatch {
        order: step.order,
        ..TaskPatch::default()
    };
    if moved {
        match by {
            Columns::Section => {
                let section_id = if step.to == NONE {
                    None
                } else {
                    let section = scope
                        .sections
                        .iter()
                        .find(|section| section.id == step.to)
                        .ok_or_else(|| {
                            DomainError::invalid("to", "this section no longer exists")
                        })?;
                    if section.project_id != task.project_id {
                        return Err(DomainError::invalid(
                            "to",
                            "this section is in another project",
                        ));
                    }
                    Some(section.id.clone())
                };
                // A card dropped in another section leaves its parent, if it had one.
                return crate::tree::place(
                    tasks,
                    &task.id,
                    Placement {
                        project_id: task.project_id.clone(),
                        section_id,
                        parent_id: None,
                        order: step.order,
                    },
                    now,
                );
            }
            Columns::Priority => patch.priority = Some(priority(&step.to)?),
            Columns::Label => {
                if step.to != NONE && !scope.labels.iter().any(|label| label.id == step.to) {
                    return Err(DomainError::invalid("to", "this label no longer exists"));
                }
                patch.labels = Some(relabel(&task.labels, &step.from, &step.to));
            }
            Columns::Due => {
                let next = due(&step.to, task.due, scope)?;
                if next != task.due {
                    patch.due = Some(next);
                }
            }
        }
    }
    let mut changed = task.clone();
    changed.apply(patch, now)?;
    Ok(vec![changed])
}

/// What a task added at the bottom of column `key` starts with: the column's section, priority,
/// label or due date, in the project `project_id` when the board belongs to one.
pub fn prefill(
    by: Columns,
    key: &str,
    project_id: Option<&str>,
    scope: &Scope,
) -> Result<Context, DomainError> {
    let mut context = Context {
        project_id: project_id.map(str::to_owned),
        ..Context::default()
    };
    match by {
        Columns::Section => {
            if key != NONE {
                context.section_id = Some(key.to_owned());
            }
        }
        Columns::Priority => context.priority = Some(priority(key)?),
        Columns::Label => {
            if key != NONE {
                context.labels = vec![key.to_owned()];
            }
        }
        Columns::Due => match due(key, None, scope)? {
            Some(due) => context.date = Some(due.date),
            None => context.undated = true,
        },
    }
    Ok(context)
}
