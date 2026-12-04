//! Grouping sorted tasks into titled groups.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::filter::context::{Context, epoch_days};
use crate::model::{NO_PRIORITY, Task};

/// How to group.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum GroupBy {
    /// One group, key `all`.
    #[default]
    None,
    /// `overdue`, `earlier` (completed tasks due before today), `today`, `tomorrow`,
    /// `next-7-days` (2 to 7 days ahead), `later`, `no-date`.
    Due,
    /// `p1` .. `p4`.
    Priority,
    /// Project ids in sidebar order.
    Project,
    /// Label ids by label order; a task with several labels is in each group; `none` for
    /// tasks without labels, last.
    Label,
    /// `none` (no section) first, then section ids by project and order.
    Section,
}

/// A group of task ids. `key` is stable (a fixed word or an id); `title` is for display.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub key: String,
    pub title: String,
    pub ids: Vec<String>,
}

/// Where a task goes: the group's position, key and title.
type Slot = (usize, String, String);

fn fixed(rank: usize, key: &str, title: &str) -> Slot {
    (rank, key.to_owned(), title.to_owned())
}

fn due_slot(task: &Task, context: &Context) -> Slot {
    let today = context.clock.today;
    let Some(due) = task.due else {
        return fixed(6, "no-date", "No date");
    };
    let ahead = epoch_days(due.date) - epoch_days(today);
    if !task.is_completed() && due.is_overdue(today, context.clock.now) {
        fixed(0, "overdue", "Overdue")
    } else if ahead < 0 {
        fixed(1, "earlier", "Earlier")
    } else if ahead == 0 {
        fixed(2, "today", "Today")
    } else if ahead == 1 {
        fixed(3, "tomorrow", "Tomorrow")
    } else if ahead <= 7 {
        fixed(4, "next-7-days", "Next 7 days")
    } else {
        fixed(5, "later", "Later")
    }
}

fn slots(task: &Task, by: GroupBy, context: &Context) -> Vec<Slot> {
    match by {
        GroupBy::None => vec![fixed(0, "all", "All")],
        GroupBy::Due => vec![due_slot(task, context)],
        GroupBy::Priority => {
            let level = task.priority.clamp(1, NO_PRIORITY);
            let title = if level == NO_PRIORITY {
                "No priority".to_owned()
            } else {
                format!("Priority {level}")
            };
            vec![(usize::from(level), format!("p{level}"), title)]
        }
        GroupBy::Project => {
            let (rank, title) = context.project(&task.project_id).map_or(
                (usize::MAX, "Unknown project".to_owned()),
                |(project, rank)| (rank, project.name.clone()),
            );
            vec![(rank, task.project_id.clone(), title)]
        }
        GroupBy::Label => {
            let mut found: Vec<Slot> = Vec::new();
            for id in &task.labels {
                if let (Some(label), Some(rank)) = (context.label(id), context.label_rank(id))
                    && !found.iter().any(|(_, key, _)| key == id)
                {
                    found.push((rank, id.clone(), label.name.clone()));
                }
            }
            if found.is_empty() {
                found.push(fixed(usize::MAX, "none", "No labels"));
            }
            found
        }
        GroupBy::Section => {
            let section = task
                .section_id
                .as_deref()
                .and_then(|id| context.section(id));
            match section {
                Some((section, rank)) => vec![(rank + 1, section.id.clone(), section.name.clone())],
                None => vec![fixed(0, "none", "No section")],
            }
        }
    }
}

/// Groups tasks, keeping their order inside each group. Groups come in a fixed order for the
/// kind of grouping, and empty groups are left out.
pub fn group(tasks: &[&Task], by: GroupBy, context: &Context) -> Vec<Group> {
    let mut groups: Vec<(usize, Group)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for task in tasks {
        for (rank, key, title) in slots(task, by, context) {
            let at = *index.entry(key.clone()).or_insert_with(|| {
                groups.push((
                    rank,
                    Group {
                        key,
                        title,
                        ids: Vec::new(),
                    },
                ));
                groups.len() - 1
            });
            groups[at].1.ids.push(task.id.clone());
        }
    }
    groups.sort_by(|(a, left), (b, right)| a.cmp(b).then_with(|| left.key.cmp(&right.key)));
    groups.into_iter().map(|(_, group)| group).collect()
}
