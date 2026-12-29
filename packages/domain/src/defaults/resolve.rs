//! Resolving defaults: which value a new task starts with, field by field.
//!
//! Order, highest first: values the user typed or picked in the editor, then quick-add syntax in
//! the title, then the context (the view the task is added from), then the project's defaults
//! (and its parent projects'), then the global defaults, then the app's own
//! (`TaskDefaults::app`). Labels add up across every level except the typed one, which replaces
//! them. Relative dates count from the caller's `today`.

use std::collections::HashSet;

use jiff::civil::{Date, Time};
use serde::{Deserialize, Serialize};

use crate::commands::NewTask;
use crate::defaults::model::{RepeatDefault, StartDefault, TaskDefaults, TimeDefault, plus};
use crate::model::{Due, Label, Project, Recurrence, Reminder, Section};

/// What the view a task is added from implies: Today and a calendar day set the date, a label
/// page adds the label, a project or section page puts it there.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Context {
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub project_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub section_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    #[serde(default)]
    pub labels: Vec<String>,
    /// `YYYY-MM-DD`: the due date.
    #[cfg_attr(feature = "ts", ts(optional, type = "string"))]
    #[serde(default)]
    pub date: Option<Date>,
    /// No due date, whatever the defaults say (a board's "No Date" column).
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undated: bool,
    /// 1 to 4 (a board's priority column).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
}

/// Concrete values for a new task, each optional: what the user typed or picked in the editor,
/// or what the quick-add parser read from the title. `due: null` (and `start`, `recurrence`)
/// means "explicitly none" and wins over every default.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Typed {
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<Due>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::commands::double_option"
    )]
    pub due: Option<Option<Due>>,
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
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<Recurrence>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::commands::double_option"
    )]
    pub recurrence: Option<Option<Recurrence>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminders: Option<Vec<Reminder>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_mode: Option<crate::model::ReminderMode>,
}

/// Every level that feeds a new task, except the project's defaults, which `resolve` reads from
/// the project the task ends up in.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Layers {
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<TaskDefaults>"))]
    #[serde(default)]
    pub global: TaskDefaults,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Context>"))]
    #[serde(default)]
    pub context: Context,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Typed>"))]
    #[serde(default)]
    pub parsed: Typed,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Typed>"))]
    #[serde(default)]
    pub typed: Typed,
}

/// The projects, sections and labels that exist, to check ids against.
#[derive(Clone, Copy, Debug)]
pub struct Catalog<'a> {
    pub projects: &'a [Project],
    pub sections: &'a [Section],
    pub labels: &'a [Label],
}

/// Most parent projects whose defaults are read.
const MAX_DEPTH: usize = 32;

impl Catalog<'_> {
    fn project(&self, id: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.id == id)
    }

    fn has_label(&self, id: &str) -> bool {
        self.labels.iter().any(|label| label.id == id)
    }

    fn in_project(&self, section: &str, project: &str) -> bool {
        self.sections
            .iter()
            .any(|item| item.id == section && item.project_id == project)
    }

    /// The defaults of a project and its parents, nearest first.
    fn chain(&self, id: &str) -> Vec<&TaskDefaults> {
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = self.project(id);
        while let Some(project) = current {
            if !seen.insert(project.id.as_str()) || seen.len() > MAX_DEPTH {
                break;
            }
            if let Some(defaults) = &project.defaults {
                chain.push(defaults);
            }
            current = project
                .parent_id
                .as_deref()
                .and_then(|parent| self.project(parent));
        }
        chain
    }
}

/// The first value a level sets, from the nearest project defaults to the app's own.
fn pick<T: Clone>(
    levels: &[&TaskDefaults],
    field: impl Fn(&TaskDefaults) -> Option<T>,
) -> Option<T> {
    levels.iter().find_map(|defaults| field(defaults))
}

fn with_time(date: Date, time: Option<Time>) -> Due {
    Due { date, time }
}

/// The fields a new task starts with. `order` is left at 0 for the caller to set; the parent
/// (for a subtask) is passed through from `typed`.
pub fn resolve(layers: &Layers, catalog: Catalog<'_>, today: Date) -> NewTask {
    let Layers {
        global,
        context,
        parsed,
        typed,
    } = layers;
    let exists = |id: &Option<String>| -> Option<String> {
        id.clone().filter(|id| catalog.project(id).is_some())
    };
    let project_id = exists(&typed.project_id)
        .or_else(|| exists(&parsed.project_id))
        .or_else(|| exists(&context.project_id))
        .or_else(|| exists(&global.project_id))
        .or_else(|| {
            catalog
                .projects
                .iter()
                .find(|project| project.inbox)
                .map(|project| project.id.clone())
        })
        .unwrap_or_default();

    let app = TaskDefaults::app();
    let mut levels = catalog.chain(&project_id);
    levels.push(global);
    levels.push(&app);

    let section_id = [
        &typed.section_id,
        &parsed.section_id,
        &context.section_id,
        &levels.iter().find_map(|level| level.section_id.clone()),
    ]
    .into_iter()
    .flatten()
    .find(|section| catalog.in_project(section, &project_id))
    .cloned();

    let due_time = pick(&levels, |level| level.due_time).and_then(TimeDefault::time);
    let timed = |due: Due| match due.time {
        Some(_) => due,
        None => with_time(due.date, due_time),
    };

    let recurrence = match (&typed.recurrence, &parsed.recurrence) {
        (Some(chosen), _) | (None, Some(chosen)) => chosen.clone(),
        (None, None) if context.undated => None,
        (None, None) => match pick(&levels, |level| level.recurrence.clone()) {
            Some(RepeatDefault::Every { recurrence }) => Some(recurrence),
            _ => None,
        },
    };

    let mut due = match (typed.due, parsed.due) {
        (Some(chosen), _) => chosen,
        (None, Some(chosen)) => chosen.map(timed),
        (None, None) => match context.date {
            Some(date) => Some(timed(Due::day(date))),
            None if context.undated => None,
            None => pick(&levels, |level| level.due)
                .and_then(|default| default.date(today))
                .map(|date| timed(Due::day(date))),
        },
    };
    if due.is_none()
        && let Some(recurrence) = &recurrence
    {
        let date = recurrence
            .parse()
            .map_or(today, |rule| crate::recurrence::first(&rule, today));
        due = Some(timed(Due::day(date)));
    }

    let start_time = pick(&levels, |level| level.start_time).and_then(TimeDefault::time);
    let start_timed = |start: Due| match start.time {
        Some(_) => start,
        None => with_time(start.date, start_time),
    };
    let start = match (typed.start, parsed.start) {
        (Some(chosen), _) => chosen,
        (None, Some(chosen)) => chosen.map(start_timed),
        (None, None) => {
            let relative = |days: u16| Some(start_timed(Due::day(plus(today, i64::from(days)))));
            match pick(&levels, |level| level.start).unwrap_or(StartDefault::None) {
                StartDefault::None => None,
                StartDefault::Today => relative(0),
                StartDefault::Tomorrow => relative(1),
                StartDefault::DayAfter => relative(2),
                StartDefault::NextWeek => relative(7),
                StartDefault::InDays { days } => relative(days),
                StartDefault::DueDate => due.map(|due| start_timed(Due::day(due.date))),
                StartDefault::DueTime => due,
                StartDefault::BeforeDue { days } => {
                    due.map(|due| start_timed(Due::day(plus(due.date, -i64::from(days)))))
                }
            }
        }
    };

    let labels = if let Some(labels) = &typed.labels {
        labels.clone()
    } else {
        let mut all: Vec<String> = Vec::new();
        for level in levels.iter().rev() {
            all.extend(level.labels.iter().flatten().cloned());
        }
        all.extend(context.labels.iter().cloned());
        all.extend(parsed.labels.iter().flatten().cloned());
        all
    };
    let mut seen = HashSet::new();
    let labels = labels
        .into_iter()
        .filter(|label| catalog.has_label(label) && seen.insert(label.clone()))
        .collect();

    NewTask {
        project_id,
        section_id,
        parent_id: typed.parent_id.clone(),
        title: typed
            .title
            .clone()
            .or_else(|| parsed.title.clone())
            .unwrap_or_default(),
        notes: typed
            .notes
            .clone()
            .or_else(|| pick(&levels, |level| level.notes.clone()))
            .unwrap_or_default(),
        due,
        priority: typed
            .priority
            .or(parsed.priority)
            .or(context.priority)
            .or_else(|| pick(&levels, |level| level.priority)),
        labels,
        order: 0.0,
        start,
        recurrence,
        reminders: typed
            .reminders
            .clone()
            .or_else(|| {
                pick(&levels, |level| level.reminders.clone()).map(|mut defaults| {
                    defaults.retain(|r| {
                        !matches!(r, Reminder::AtDateTime { .. } | Reminder::Interval { .. })
                    });
                    defaults
                })
            })
            .unwrap_or_default(),
        reminder_mode: typed
            .reminder_mode
            .or_else(|| pick(&levels, |level| level.reminder_mode))
            .unwrap_or_default(),
    }
}
