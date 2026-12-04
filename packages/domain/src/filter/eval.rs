//! Evaluation. Each query is first compiled against the `Context` (names resolved to ids,
//! relative dates to calendar dates) and then run over the tasks.

use std::collections::HashSet;

use jiff::civil::Date;
use serde::{Deserialize, Serialize};

use crate::filter::ast::{DateRef, Filter};
use crate::filter::context::Context;
use crate::filter::text;
use crate::model::{Task, Timestamp};

/// A filter with names and dates resolved.
enum Plan<'a> {
    All,
    And(Vec<Plan<'a>>),
    Or(Vec<Plan<'a>>),
    Not(Box<Plan<'a>>),
    /// Due from the first date through the second, inclusive.
    Between(Date, Date),
    Before(Date),
    After(Date),
    Overdue,
    NoDate,
    HasDate,
    /// The creation (or with `true`, change) time is before the timestamp.
    StampBefore(bool, Timestamp),
    /// The creation (or with `true`, change) time is at or after the timestamp.
    StampFrom(bool, Timestamp),
    Priority(u8),
    Projects(HashSet<&'a str>),
    Sections(HashSet<&'a str>),
    Labels(HashSet<&'a str>),
    NoLabels,
    HasLabels,
    Subtask,
    Parent,
    HasNotes,
    Recurring,
    Completed,
    Open,
    Search(Vec<String>),
    /// Time spent is more (or with `true`, less) than the milliseconds.
    Spent(bool, i64),
    /// The estimate is more (or with `true`, less) than the minutes; no estimate never matches.
    Estimate(bool, u32),
    HasEstimate,
    OverEstimate,
}

fn days(date: Date, count: i64) -> Date {
    date.saturating_add(jiff::Span::new().days(count))
}

/// The Monday of `date`'s week.
fn monday(date: Date) -> Date {
    days(date, -i64::from(date.weekday().to_monday_zero_offset()))
}

fn compile<'a>(filter: &Filter, context: &Context<'a>) -> Plan<'a> {
    let today = context.clock.today;
    let clock = context.clock;
    let date = |value: &DateRef| value.resolve(today);
    match filter {
        Filter::All => Plan::All,
        Filter::And { filters } => Plan::And(filters.iter().map(|f| compile(f, context)).collect()),
        Filter::Or { filters } => Plan::Or(filters.iter().map(|f| compile(f, context)).collect()),
        Filter::Not { filter } => Plan::Not(Box::new(compile(filter, context))),
        Filter::Today => Plan::Between(today, today),
        Filter::Tomorrow => {
            let day = days(today, 1);
            Plan::Between(day, day)
        }
        Filter::Yesterday => {
            let day = days(today, -1);
            Plan::Between(day, day)
        }
        Filter::Overdue => Plan::Overdue,
        Filter::NoDate => Plan::NoDate,
        Filter::HasDate => Plan::HasDate,
        Filter::NextDays { days: count } => Plan::Between(today, days(today, i64::from(*count))),
        Filter::ThisWeek => {
            let start = monday(today);
            Plan::Between(start, days(start, 6))
        }
        Filter::NextWeek => {
            let start = days(monday(today), 7);
            Plan::Between(start, days(start, 6))
        }
        Filter::ThisMonth => Plan::Between(today.first_of_month(), today.last_of_month()),
        Filter::Due { date: value } => {
            let day = date(value);
            Plan::Between(day, day)
        }
        Filter::DueBefore { date: value } => Plan::Before(date(value)),
        Filter::DueAfter { date: value } => Plan::After(date(value)),
        Filter::CreatedBefore { date: value } => {
            Plan::StampBefore(false, clock.midnight(date(value)))
        }
        Filter::CreatedAfter { date: value } => {
            Plan::StampFrom(false, clock.midnight(days(date(value), 1)))
        }
        Filter::ModifiedBefore { date: value } => {
            Plan::StampBefore(true, clock.midnight(date(value)))
        }
        Filter::ModifiedAfter { date: value } => {
            Plan::StampFrom(true, clock.midnight(days(date(value), 1)))
        }
        Filter::Priority { level } => Plan::Priority(*level),
        Filter::Project { name, subprojects } => {
            Plan::Projects(context.project_ids(name, *subprojects))
        }
        Filter::Section { name } => Plan::Sections(context.section_ids(name)),
        Filter::Label { name } => Plan::Labels(context.label_ids(name)),
        Filter::NoLabels => Plan::NoLabels,
        Filter::HasLabels => Plan::HasLabels,
        Filter::Subtask => Plan::Subtask,
        Filter::Parent => Plan::Parent,
        Filter::HasNotes => Plan::HasNotes,
        Filter::Completed => Plan::Completed,
        Filter::Open => Plan::Open,
        Filter::Search { text: value } => Plan::Search(text::words(value)),
        Filter::Recurring => Plan::Recurring,
        Filter::SpentOver { minutes } => Plan::Spent(false, i64::from(*minutes) * 60_000),
        Filter::SpentUnder { minutes } => Plan::Spent(true, i64::from(*minutes) * 60_000),
        Filter::EstimateOver { minutes } => Plan::Estimate(false, *minutes),
        Filter::EstimateUnder { minutes } => Plan::Estimate(true, *minutes),
        Filter::HasEstimate => Plan::HasEstimate,
        Filter::NoEstimate => Plan::Not(Box::new(Plan::HasEstimate)),
        Filter::OverEstimate => Plan::OverEstimate,
    }
}

fn stamp(task: &Task, modified: bool) -> Timestamp {
    if modified {
        task.updated_at
    } else {
        task.created_at
    }
}

fn eval(plan: &Plan, task: &Task, context: &Context) -> bool {
    let due = task.due.map(|due| due.date);
    match plan {
        Plan::All => true,
        Plan::And(plans) => plans.iter().all(|plan| eval(plan, task, context)),
        Plan::Or(plans) => plans.iter().any(|plan| eval(plan, task, context)),
        Plan::Not(plan) => !eval(plan, task, context),
        Plan::Between(start, end) => due.is_some_and(|date| *start <= date && date <= *end),
        Plan::Before(limit) => due.is_some_and(|date| date < *limit),
        Plan::After(limit) => due.is_some_and(|date| date > *limit),
        Plan::Overdue => {
            !task.is_completed()
                && task
                    .due
                    .is_some_and(|due| due.is_overdue(context.clock.today, context.clock.now))
        }
        Plan::NoDate => task.due.is_none(),
        Plan::HasDate => task.due.is_some(),
        Plan::StampBefore(modified, limit) => stamp(task, *modified) < *limit,
        Plan::StampFrom(modified, limit) => stamp(task, *modified) >= *limit,
        Plan::Priority(level) => task.priority == *level,
        Plan::Projects(ids) => ids.contains(task.project_id.as_str()),
        Plan::Sections(ids) => task
            .section_id
            .as_deref()
            .is_some_and(|id| ids.contains(id)),
        Plan::Labels(ids) => task.labels.iter().any(|id| ids.contains(id.as_str())),
        Plan::NoLabels => task.labels.is_empty(),
        Plan::HasLabels => !task.labels.is_empty(),
        Plan::Subtask => task.parent_id.is_some(),
        Plan::Parent => context.has_subtasks(&task.id),
        Plan::HasNotes => !task.notes.trim().is_empty(),
        Plan::Recurring => task.is_recurring(),
        Plan::Completed => task.is_completed(),
        Plan::Open => !task.is_completed(),
        Plan::Search(words) => !words.is_empty() && text::contains(task, words, context),
        Plan::Spent(under, limit) => {
            let spent = context.spent(&task.id);
            if *under {
                spent < *limit
            } else {
                spent > *limit
            }
        }
        Plan::Estimate(under, limit) => task.estimate_minutes.is_some_and(|estimate| {
            if *under {
                estimate < *limit
            } else {
                estimate > *limit
            }
        }),
        Plan::HasEstimate => task.estimate_minutes.is_some(),
        Plan::OverEstimate => task
            .estimate_minutes
            .is_some_and(|estimate| context.spent(&task.id) > i64::from(estimate) * 60_000),
    }
}

/// A compiled query, ready to run over many tasks.
struct Query<'a> {
    plan: Plan<'a>,
    /// False when the query never names `completed`: completed tasks then never match.
    completed: bool,
}

impl<'a> Query<'a> {
    fn new(filter: &Filter, context: &Context<'a>) -> Self {
        Self {
            plan: compile(filter, context),
            completed: filter.mentions_completed(),
        }
    }

    fn matches(&self, task: &Task, context: &Context) -> bool {
        (self.completed || !task.is_completed()) && eval(&self.plan, task, context)
    }
}

/// True when the task matches the query. Like every query, one that never names `completed`
/// leaves completed tasks out. To test many tasks, `select` compiles the query only once.
pub fn matches(filter: &Filter, task: &Task, context: &Context) -> bool {
    Query::new(filter, context).matches(task, context)
}

/// The matching tasks of each query, in input order.
pub(crate) fn pick<'t>(
    filters: &[Filter],
    tasks: &'t [Task],
    context: &Context,
) -> Vec<Vec<&'t Task>> {
    filters
        .iter()
        .map(|filter| {
            let query = Query::new(filter, context);
            tasks
                .iter()
                .filter(|task| query.matches(task, context))
                .collect()
        })
        .collect()
}

/// Ids of the matching tasks of each query, in input order.
pub fn select(filters: &[Filter], tasks: &[Task], context: &Context) -> Vec<Vec<String>> {
    pick(filters, tasks, context)
        .into_iter()
        .map(|tasks| tasks.into_iter().map(|task| task.id.clone()).collect())
        .collect()
}

/// What a warning is about.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum WarningKind {
    Project,
    Section,
    Label,
}

/// A name in a query that matches nothing right now. It is not an error: the project, section
/// or label may be created or renamed later.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    pub kind: WarningKind,
    pub name: String,
    pub message: String,
}

/// Lists project, section and label names that match nothing, once each, in query order.
pub fn check(filters: &[Filter], context: &Context) -> Vec<Warning> {
    fn walk(filter: &Filter, context: &Context, found: &mut Vec<Warning>) {
        let (kind, name, missing) = match filter {
            Filter::And { filters } | Filter::Or { filters } => {
                for filter in filters {
                    walk(filter, context, found);
                }
                return;
            }
            Filter::Not { filter } => return walk(filter, context, found),
            Filter::Project { name, .. } => (
                WarningKind::Project,
                name,
                context.project_ids(name, false).is_empty(),
            ),
            Filter::Section { name } => (
                WarningKind::Section,
                name,
                context.section_ids(name).is_empty(),
            ),
            Filter::Label { name } => {
                (WarningKind::Label, name, context.label_ids(name).is_empty())
            }
            _ => return,
        };
        let known = found.iter().any(|warning| {
            warning.kind == kind && warning.name.to_lowercase() == name.to_lowercase()
        });
        if missing && !known {
            let what = match kind {
                WarningKind::Project => "project",
                WarningKind::Section => "section",
                WarningKind::Label => "label",
            };
            found.push(Warning {
                kind,
                name: name.clone(),
                message: format!("No {what} is named {name}"),
            });
        }
    }
    let mut found = Vec::new();
    for filter in filters {
        walk(filter, context, &mut found);
    }
    found
}
