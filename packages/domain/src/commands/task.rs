use jiff::SignedDuration;
use jiff::civil::{Date, DateTime};
use serde::{Deserialize, Serialize};

use crate::commands::clean_title;
use crate::error::DomainError;
use crate::model::NO_PRIORITY;
use crate::model::{Due, Link, MAX_BEFORE, Recurrence, Reminder, ReminderMode, Task, Timestamp};
use crate::recurrence::Rule;

/// Longest notes, in characters.
pub const MAX_NOTES: usize = 100_000;

/// What a user enters to create a task.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewTask {
    pub project_id: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub section_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub parent_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub due: Option<Due>,
    /// 1 (highest) to 4 (none); absent means 4.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub priority: Option<u8>,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub order: f64,
    /// The start (hide until) date.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default)]
    pub start: Option<Due>,
    /// How the task repeats. A recurring task needs a due date.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default)]
    pub recurrence: Option<Recurrence>,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<Reminder>>"))]
    #[serde(default)]
    pub reminders: Vec<Reminder>,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<ReminderMode>"))]
    #[serde(default)]
    pub reminder_mode: ReminderMode,
}

/// A change to a task's own fields. Absent fields stay as they are; `due: null` clears the due
/// date. Moving a task (project, section, parent) goes through `crate::tree::place`, which
/// keeps subtasks with their parent.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    /// Outer `None`: unchanged. `Some(None)`: cleared.
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<Due>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::commands::double_option"
    )]
    pub due: Option<Option<Due>>,
    /// The start (hide until) date. Outer `None`: unchanged. `Some(None)`: cleared.
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<Due>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::commands::double_option"
    )]
    pub start: Option<Option<Due>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<f64>,
    /// The time estimate in minutes. Outer `None`: unchanged. `Some(None)`: cleared.
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<u32>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::commands::double_option"
    )]
    pub estimate_minutes: Option<Option<u32>>,
    /// Replaces the reminder list (#7).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminders: Option<Vec<Reminder>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_mode: Option<ReminderMode>,
}

/// The longest time estimate, in minutes (a thousand hours).
pub const MAX_ESTIMATE: u32 = 60_000;

fn check_estimate(value: Option<u32>) -> Result<Option<u32>, DomainError> {
    match value {
        Some(0) => Ok(None),
        Some(minutes) if minutes > MAX_ESTIMATE => Err(DomainError::invalid(
            "estimateMinutes",
            format!("must be at most {} hours", MAX_ESTIMATE / 60),
        )),
        other => Ok(other),
    }
}

fn check_priority(value: u8) -> Result<u8, DomainError> {
    if (1..=NO_PRIORITY).contains(&value) {
        Ok(value)
    } else {
        Err(DomainError::invalid("priority", "must be 1, 2, 3 or 4"))
    }
}

/// Keeps the first of each label id, in order.
fn clean_labels(labels: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    labels
        .into_iter()
        .filter(|label| !label.is_empty() && seen.insert(label.clone()))
        .collect()
}

fn clean_notes(value: &str) -> Result<String, DomainError> {
    if value.chars().count() > MAX_NOTES {
        return Err(DomainError::invalid(
            "notes",
            format!("must be at most {MAX_NOTES} characters"),
        ));
    }
    Ok(value.to_owned())
}

/// Minute and hour repeats run by the clock, so they need a due time.
fn check_timed(recurrence: &Recurrence, due: Option<Due>) -> Result<(), DomainError> {
    // Stored rules were checked when set; an unreadable one must not block other edits.
    let Ok(rule) = Rule::parse(&recurrence.rule) else {
        return Ok(());
    };
    if rule.frequency.is_timed() && due.is_none_or(|due| due.time.is_none()) {
        return Err(DomainError::invalid(
            "recurrence",
            "a task that repeats every few minutes or hours needs a due time",
        ));
    }
    Ok(())
}

/// Keeps the first of each reminder, in order, and checks offsets and anchors.
pub(crate) fn clean_reminders(reminders: Vec<Reminder>) -> Result<Vec<Reminder>, DomainError> {
    let mut kept: Vec<Reminder> = Vec::new();
    for reminder in reminders {
        if let Reminder::BeforeDue { minutes } = reminder
            && !(1..=MAX_BEFORE).contains(&minutes)
        {
            return Err(DomainError::invalid(
                "reminders",
                format!("a reminder before due must be 1 to {MAX_BEFORE} minutes before"),
            ));
        }
        if matches!(reminder, Reminder::Interval { minutes: 0, .. }) {
            return Err(DomainError::invalid(
                "reminders",
                "a repeating reminder needs a positive interval in minutes",
            ));
        }
        if let Reminder::AtDateTime { at } | Reminder::Interval { at, .. } = reminder
            && (at.year() < 1 || at.subsec_nanosecond() != 0)
        {
            return Err(DomainError::invalid(
                "reminders",
                "expected a local reminder time in YYYY-MM-DDTHH:MM:SS",
            ));
        }
        if !kept.contains(&reminder) {
            kept.push(reminder);
        }
    }
    Ok(kept)
}

pub(crate) fn check_project(value: &str) -> Result<String, DomainError> {
    if value.trim().is_empty() {
        return Err(DomainError::invalid("projectId", "must not be empty"));
    }
    Ok(value.to_owned())
}

impl NewTask {
    pub fn create(self, id: String, now: Timestamp) -> Result<Task, DomainError> {
        let recurrence = match self.recurrence {
            Some(recurrence) => {
                if self.due.is_none() {
                    return Err(DomainError::invalid(
                        "recurrence",
                        "a recurring task needs a due date",
                    ));
                }
                let recurrence = Recurrence::new(&recurrence.rule, recurrence.from_completion)?;
                check_timed(&recurrence, self.due)?;
                Some(recurrence)
            }
            None => None,
        };
        Ok(Task {
            source_id: None,
            links: Vec::new(),
            id,
            project_id: check_project(&self.project_id)?,
            section_id: self.section_id,
            parent_id: self.parent_id,
            title: clean_title("title", &self.title)?,
            notes: clean_notes(&self.notes)?,
            due: self.due,
            start: self.start,
            recurrence,
            priority: check_priority(self.priority.unwrap_or(NO_PRIORITY))?,
            labels: clean_labels(self.labels),
            reminders: clean_reminders(self.reminders)?,
            reminder_mode: self.reminder_mode,
            estimate_minutes: None,
            completed_at: None,
            order: self.order,
            created_at: now,
            updated_at: now,
        })
    }
}

impl Task {
    /// Checks a whole task, as it arrives in a sync push, against the rules its commands
    /// enforce: a project, a title, notes, priority, estimate, reminders, and a recurrence
    /// that parses, has a due date, and has a due time when it repeats by the clock. Rules
    /// across tasks (subtasks with their parent, `crate::tree::blockers`) stay with the apps.
    pub fn check(&self) -> Result<(), DomainError> {
        if let Some(id) = &self.source_id {
            crate::commands::check_source_id(id)?;
        }
        Link::check(&self.links)?;
        check_project(&self.project_id)?;
        if self.parent_id.as_deref() == Some(self.id.as_str()) {
            return Err(DomainError::invalid(
                "parentId",
                "a task cannot be its own subtask",
            ));
        }
        clean_title("title", &self.title)?;
        clean_notes(&self.notes)?;
        check_priority(self.priority)?;
        check_estimate(self.estimate_minutes)?;
        clean_reminders(self.reminders.clone())?;
        if let Some(recurrence) = &self.recurrence {
            if self.due.is_none() {
                return Err(DomainError::invalid(
                    "recurrence",
                    "a recurring task needs a due date",
                ));
            }
            Recurrence::new(&recurrence.rule, recurrence.from_completion)?;
            check_timed(recurrence, self.due)?;
        }
        Ok(())
    }

    /// Applies a patch, all or nothing: on an error the task is unchanged.
    pub fn apply(&mut self, patch: TaskPatch, now: Timestamp) -> Result<(), DomainError> {
        let mut next = self.clone();
        if let Some(title) = patch.title {
            next.title = clean_title("title", &title)?;
        }
        if let Some(notes) = patch.notes {
            next.notes = clean_notes(&notes)?;
        }
        if let Some(due) = patch.due {
            next.due = due;
            // A recurring task needs a due date: clearing it stops the repeats.
            if due.is_none() {
                next.recurrence = None;
            }
        }
        if let Some(start) = patch.start {
            next.start = start;
        }
        if let Some(recurrence) = &next.recurrence {
            check_timed(recurrence, next.due)?;
        }
        if let Some(priority) = patch.priority {
            next.priority = check_priority(priority)?;
        }
        if let Some(labels) = patch.labels {
            next.labels = clean_labels(labels);
        }
        if let Some(order) = patch.order {
            next.order = order;
        }
        if let Some(estimate) = patch.estimate_minutes {
            next.estimate_minutes = check_estimate(estimate)?;
        }
        if let Some(reminders) = patch.reminders {
            next.reminders = clean_reminders(reminders)?;
        }
        if let Some(mode) = patch.reminder_mode {
            next.reminder_mode = mode;
        }
        next.updated_at = now;
        *self = next;
        Ok(())
    }

    pub fn complete(&mut self, now: Timestamp) {
        if self.completed_at.is_none() {
            self.completed_at = Some(now);
            self.updated_at = now;
        }
    }

    /// Sets or removes (`None`) how the task repeats. A recurring task needs a due date, so a
    /// task without one becomes due `today`. Minute and hour repeats need a due
    /// time. The rule is stored in canonical form.
    pub fn set_recurrence(
        &mut self,
        recurrence: Option<Recurrence>,
        today: Date,
        now: Timestamp,
    ) -> Result<(), DomainError> {
        let Some(recurrence) = recurrence else {
            if self.recurrence.take().is_some() {
                self.updated_at = now;
            }
            return Ok(());
        };
        let recurrence = Recurrence::new(&recurrence.rule, recurrence.from_completion)?;
        let due = self.due.unwrap_or(Due::day(today));
        check_timed(&recurrence, Some(due))?;
        self.due = Some(due);
        self.recurrence = Some(recurrence);
        self.updated_at = now;
        Ok(())
    }

    /// The task moved to its next occurrence after a completion at the local time `completed`:
    /// still open, due on the next date, the start date moved by
    /// the same amount, and `COUNT` lowered by one. `None` when the task does not repeat, its
    /// series has ended, or its rule cannot be read; the caller then completes it normally.
    pub fn roll(&self, now: Timestamp, completed: DateTime) -> Option<Self> {
        let recurrence = self.recurrence.as_ref()?;
        let mut rule = Rule::parse(&recurrence.rule).ok()?;
        let due = self.due.unwrap_or(Due::day(completed.date()));
        let next =
            crate::recurrence::step(&rule, due, recurrence.from_completion, completed).ok()??;
        let mut rolled = self.clone();
        if let Some(count) = rule.count.filter(|count| *count > 1) {
            rule.count = Some(count - 1);
        }
        rolled.recurrence = Some(Recurrence {
            rule: rule.to_string(),
            from_completion: recurrence.from_completion,
        });
        rolled.start = self
            .start
            .map(|start| crate::recurrence::shift(start, due, next, rule.frequency.is_timed()));
        // Preserve the actual distance to the due time, including short months and
        // repeats based on completion. All-day dates move by whole days.
        let local = |value: Due| value.date.to_datetime(value.time.unwrap_or_default());
        let delta = local(due).duration_until(local(next));
        for reminder in &mut rolled.reminders {
            if let Reminder::AtDateTime { at } | Reminder::Interval { at, .. } = reminder
                && let Ok(moved) = at.checked_add(SignedDuration::from_secs(delta.as_secs()))
                && moved.year() > 0
            {
                *at = moved;
            }
        }
        rolled.due = Some(next);
        rolled.completed_at = None;
        rolled.updated_at = now;
        Some(rolled)
    }

    pub fn reopen(&mut self, now: Timestamp) {
        if self.completed_at.is_some() {
            self.completed_at = None;
            self.updated_at = now;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::date;

    fn task() -> Task {
        NewTask {
            project_id: "inbox".to_owned(),
            title: "Buy milk".to_owned(),
            ..NewTask::default()
        }
        .create("t1".to_owned(), 100)
        .expect("valid")
    }

    #[test]
    fn sets_and_clears_a_time_estimate() {
        let mut task = task();
        assert_eq!(task.estimate_minutes, None);
        let estimate = |value: Option<u32>| TaskPatch {
            estimate_minutes: Some(value),
            ..TaskPatch::default()
        };
        task.apply(estimate(Some(90)), 200).expect("valid");
        assert_eq!(task.estimate_minutes, Some(90));
        assert!(task.apply(estimate(Some(MAX_ESTIMATE + 1)), 300).is_err());
        assert_eq!(task.estimate_minutes, Some(90));
        // Zero means none.
        task.apply(estimate(Some(0)), 400).expect("valid");
        assert_eq!(task.estimate_minutes, None);
        task.apply(estimate(Some(5)), 500).expect("valid");
        task.apply(estimate(None), 600).expect("valid");
        assert_eq!(task.estimate_minutes, None);
        // Absent from stored data, and not written when unset.
        let json = serde_json::to_value(&task).expect("serializes");
        assert!(json.get("estimateMinutes").is_none());
    }

    #[test]
    fn creates_an_open_task() {
        let task = task();
        assert_eq!(task.title, "Buy milk");
        assert!(!task.is_completed());
        assert_eq!((task.created_at, task.updated_at), (100, 100));
    }

    #[test]
    fn rejects_a_blank_title() {
        let input = NewTask {
            project_id: "inbox".to_owned(),
            title: "   ".to_owned(),
            ..NewTask::default()
        };
        assert_eq!(
            input.create("t1".to_owned(), 1),
            Err(DomainError::invalid("title", "must not be empty"))
        );
    }

    #[test]
    fn creates_with_start_recurrence_and_reminders() {
        let input = NewTask {
            project_id: "inbox".to_owned(),
            title: "Rent".to_owned(),
            due: Some(Due::day(date(2026, 12, 1))),
            start: Some(Due::day(date(2026, 11, 30))),
            recurrence: Some(Recurrence {
                rule: "freq=monthly".to_owned(),
                from_completion: false,
            }),
            reminders: vec![Reminder::AtDue, Reminder::AtDue, Reminder::Overdue],
            reminder_mode: ReminderMode::FiveTimes,
            ..NewTask::default()
        };
        let task = input.create("t1".to_owned(), 1).expect("valid");
        assert_eq!(task.start, Some(Due::day(date(2026, 11, 30))));
        assert_eq!(
            task.recurrence.map(|r| r.rule).as_deref(),
            Some("FREQ=MONTHLY")
        );
        assert_eq!(task.reminders, vec![Reminder::AtDue, Reminder::Overdue]);
        assert_eq!(task.reminder_mode, ReminderMode::FiveTimes);
    }

    #[test]
    fn a_recurring_new_task_needs_a_due_date() {
        let input = NewTask {
            project_id: "inbox".to_owned(),
            title: "Rent".to_owned(),
            recurrence: Some(Recurrence {
                rule: "FREQ=MONTHLY".to_owned(),
                from_completion: false,
            }),
            ..NewTask::default()
        };
        assert!(input.create("t1".to_owned(), 1).is_err());
        let bad = NewTask {
            project_id: "inbox".to_owned(),
            title: "Rent".to_owned(),
            reminders: vec![Reminder::BeforeDue { minutes: 0 }],
            ..NewTask::default()
        };
        assert!(bad.create("t1".to_owned(), 1).is_err());
    }

    #[test]
    fn complete_and_reopen_keep_the_first_completion_time() {
        let mut task = task();
        task.complete(200);
        task.complete(300);
        assert_eq!(task.completed_at, Some(200));
        task.reopen(400);
        assert_eq!(task.completed_at, None);
        assert_eq!(task.updated_at, 400);
    }

    #[test]
    fn patch_is_all_or_nothing() {
        let mut task = task();
        let patch = TaskPatch {
            notes: Some("2 litres".to_owned()),
            title: Some(String::new()),
            ..TaskPatch::default()
        };
        assert!(task.apply(patch, 200).is_err());
        assert_eq!(task.notes, "");
        assert_eq!(task.updated_at, 100);
    }

    #[test]
    fn patch_replaces_reminders_and_their_mode() {
        let mut task = task();
        let patch: TaskPatch = serde_json::from_str(
            r#"{"reminders":[{"kind":"atDue"},{"kind":"atDue"},{"kind":"beforeDue","minutes":15}],"reminderMode":"nonstop"}"#,
        )
        .expect("parses");
        task.apply(patch, 200).expect("valid");
        assert_eq!(
            task.reminders,
            [Reminder::AtDue, Reminder::BeforeDue { minutes: 15 }]
        );
        assert_eq!(task.reminder_mode, ReminderMode::Nonstop);

        let too_far: TaskPatch =
            serde_json::from_str(r#"{"reminders":[{"kind":"beforeDue","minutes":99999999}]}"#)
                .expect("parses");
        assert!(task.apply(too_far, 300).is_err());
        assert_eq!(task.reminders.len(), 2);
    }

    #[test]
    fn patch_tells_absent_due_from_null() {
        let mut task = task();
        let set: TaskPatch =
            serde_json::from_str(r#"{"due":{"date":"2026-12-24"}}"#).expect("parses");
        task.apply(set, 200).expect("valid");
        assert_eq!(task.due, Some(Due::day(date(2026, 12, 24))));

        let untouched: TaskPatch = serde_json::from_str(r#"{"title":"Milk"}"#).expect("parses");
        task.apply(untouched, 300).expect("valid");
        assert!(task.due.is_some());

        let cleared: TaskPatch = serde_json::from_str(r#"{"due":null}"#).expect("parses");
        task.apply(cleared, 400).expect("valid");
        assert_eq!(task.due, None);
    }

    #[test]
    fn loads_tasks_stored_without_optional_fields() {
        let json = r#"{"id":"t1","projectId":"p","title":"Old","createdAt":1,"updatedAt":1}"#;
        let task: Task = serde_json::from_str(json).expect("parses");
        assert_eq!(task.notes, "");
        assert_eq!(task.due, None);
    }

    #[test]
    fn check_accepts_what_commands_make() {
        assert_eq!(task().check(), Ok(()));
    }

    #[test]
    fn check_names_the_broken_field() {
        let broken = |change: fn(&mut Task)| {
            let mut task = task();
            change(&mut task);
            match task.check() {
                Err(DomainError::Invalid { field, .. }) => field,
                Ok(()) => "",
            }
        };
        assert_eq!(broken(|task| task.title = "  ".to_owned()), "title");
        assert_eq!(broken(|task| task.title = "x".repeat(501)), "title");
        assert_eq!(broken(|task| task.project_id = String::new()), "projectId");
        assert_eq!(
            broken(|task| task.parent_id = Some("t1".to_owned())),
            "parentId"
        );
        assert_eq!(
            broken(|task| task.notes = "x".repeat(MAX_NOTES + 1)),
            "notes"
        );
        assert_eq!(broken(|task| task.priority = 0), "priority");
        assert_eq!(broken(|task| task.priority = 5), "priority");
        assert_eq!(
            broken(|task| task.estimate_minutes = Some(MAX_ESTIMATE + 1)),
            "estimateMinutes"
        );
        assert_eq!(
            broken(|task| task.reminders = vec![Reminder::BeforeDue { minutes: 0 }]),
            "reminders"
        );
        assert_eq!(
            broken(|task| {
                task.recurrence = Some(Recurrence {
                    rule: "FREQ=WEEKLY".to_owned(),
                    from_completion: false,
                });
            }),
            "recurrence"
        );
        assert_eq!(
            broken(|task| {
                task.due = Some(Due::day(date(2026, 12, 4)));
                task.recurrence = Some(Recurrence {
                    rule: "FREQ=SOMETIMES".to_owned(),
                    from_completion: false,
                });
            }),
            "recurrence"
        );
        assert_eq!(
            broken(|task| {
                task.due = Some(Due::day(date(2026, 12, 4)));
                task.recurrence = Some(Recurrence {
                    rule: "FREQ=HOURLY".to_owned(),
                    from_completion: false,
                });
            }),
            "recurrence"
        );
        assert_eq!(
            broken(|task| {
                task.due = Some(Due::day(date(2026, 12, 4)));
                task.recurrence = Some(Recurrence {
                    rule: "FREQ=WEEKLY".to_owned(),
                    from_completion: true,
                });
            }),
            ""
        );
    }
}

#[cfg(test)]
mod field_tests {
    use super::*;

    #[test]
    fn priority_defaults_to_none_and_is_checked() {
        let input = NewTask {
            project_id: "inbox".to_owned(),
            title: "Task".to_owned(),
            ..NewTask::default()
        };
        assert_eq!(
            input
                .clone()
                .create("t".to_owned(), 1)
                .expect("valid")
                .priority,
            4
        );
        let bad = NewTask {
            priority: Some(0),
            ..input
        };
        assert!(bad.create("t".to_owned(), 1).is_err());
    }

    #[test]
    fn labels_drop_duplicates_and_blanks() {
        let input = NewTask {
            project_id: "inbox".to_owned(),
            title: "Task".to_owned(),
            labels: vec![
                "a".to_owned(),
                String::new(),
                "b".to_owned(),
                "a".to_owned(),
            ],
            ..NewTask::default()
        };
        assert_eq!(
            input.create("t".to_owned(), 1).expect("valid").labels,
            ["a", "b"]
        );
    }
}
