//! What a filter run needs besides the tasks: the clock and lookups by name and id, built once.

use std::collections::{HashMap, HashSet};
use std::fmt;

use jiff::civil::{Date, Time};

use crate::model::{Label, Project, Section, Task, TimeEntry, Timestamp};

/// The user's clock. The domain does no IO, so the caller passes it in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Clock {
    /// The user's local date.
    pub today: Date,
    /// The user's local wall-clock time.
    pub now: Time,
    /// The user's offset from UTC in minutes (`+60` for UTC+01:00, `-300` for UTC-05:00).
    /// Creation and change timestamps are UTC milliseconds; adding the offset maps one to the
    /// local date that `created before:` and `modified after:` compare.
    pub offset_minutes: i32,
}

const DAY_MILLIS: i64 = 86_400_000;

/// Days from 1970-01-01 to `date` (negative before it).
pub(crate) fn epoch_days(date: Date) -> i64 {
    let month = i64::from(date.month());
    let year = i64::from(date.year()) - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + i64::from(date.day()) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

impl Clock {
    /// The UTC timestamp at which `date` starts for the user.
    pub fn midnight(&self, date: Date) -> Timestamp {
        epoch_days(date) * DAY_MILLIS - i64::from(self.offset_minutes) * 60_000
    }
}

/// The clock plus indexes over projects, sections, labels and task children. Build one per
/// screen update and reuse it for every query, sort and grouping.
pub struct Context<'a> {
    pub clock: Clock,
    projects: HashMap<&'a str, (&'a Project, usize)>,
    project_names: HashMap<String, Vec<&'a str>>,
    project_children: HashMap<&'a str, Vec<&'a str>>,
    sections: HashMap<&'a str, (&'a Section, usize)>,
    section_names: HashMap<String, Vec<&'a str>>,
    labels: HashMap<&'a str, (&'a Label, usize)>,
    label_names: HashMap<String, Vec<&'a str>>,
    parents: HashSet<&'a str>,
    /// Milliseconds spent per task id, subtasks included (`with_time`).
    spent: HashMap<String, i64>,
}

impl fmt::Debug for Context<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Context")
            .field("projects", &self.projects.len())
            .field("sections", &self.sections.len())
            .field("labels", &self.labels.len())
            .finish_non_exhaustive()
    }
}

fn key(name: &str) -> String {
    name.trim().to_lowercase()
}

impl<'a> Context<'a> {
    pub fn new(
        clock: Clock,
        projects: &'a [Project],
        sections: &'a [Section],
        labels: &'a [Label],
        tasks: &'a [Task],
    ) -> Self {
        let known: HashSet<&str> = projects.iter().map(|project| project.id.as_str()).collect();
        let mut project_children: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut roots = Vec::new();
        let mut sorted: Vec<&Project> = projects.iter().collect();
        sorted.sort_by(|a, b| {
            (!a.inbox)
                .cmp(&!b.inbox)
                .then(a.order.total_cmp(&b.order))
                .then_with(|| key(&a.name).cmp(&key(&b.name)))
                .then_with(|| a.id.cmp(&b.id))
        });
        for project in &sorted {
            match project.parent_id.as_deref() {
                Some(parent) if known.contains(parent) && parent != project.id => {
                    project_children
                        .entry(parent)
                        .or_default()
                        .push(&project.id);
                }
                _ => roots.push(project.id.as_str()),
            }
        }
        // Sidebar order: depth first, siblings by order. Projects caught in a cycle come last.
        let mut ranked: Vec<&str> = Vec::with_capacity(projects.len());
        let mut seen: HashSet<&str> = HashSet::new();
        let mut stack: Vec<&str> = roots.into_iter().rev().collect();
        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            ranked.push(id);
            if let Some(children) = project_children.get(id) {
                stack.extend(children.iter().rev());
            }
        }
        for project in &sorted {
            if seen.insert(&project.id) {
                ranked.push(&project.id);
            }
        }
        let by_id: HashMap<&str, &Project> = projects
            .iter()
            .map(|project| (project.id.as_str(), project))
            .collect();
        let projects_ranked: HashMap<&str, (&Project, usize)> = ranked
            .iter()
            .enumerate()
            .filter_map(|(rank, id)| by_id.get(id).map(|project| (*id, (*project, rank))))
            .collect();
        let mut project_names: HashMap<String, Vec<&str>> = HashMap::new();
        for project in projects {
            project_names
                .entry(key(&project.name))
                .or_default()
                .push(&project.id);
            if project.inbox {
                project_names
                    .entry("inbox".to_owned())
                    .or_default()
                    .push(&project.id);
            }
        }
        for ids in project_names.values_mut() {
            ids.dedup();
        }

        let mut sorted_sections: Vec<&Section> = sections.iter().collect();
        sorted_sections.sort_by(|a, b| {
            let rank = |section: &Section| {
                projects_ranked
                    .get(section.project_id.as_str())
                    .map_or(usize::MAX, |(_, rank)| *rank)
            };
            rank(a)
                .cmp(&rank(b))
                .then(a.order.total_cmp(&b.order))
                .then_with(|| key(&a.name).cmp(&key(&b.name)))
                .then_with(|| a.id.cmp(&b.id))
        });
        let mut section_names: HashMap<String, Vec<&str>> = HashMap::new();
        for section in sections {
            section_names
                .entry(key(&section.name))
                .or_default()
                .push(&section.id);
        }

        let mut sorted_labels: Vec<&Label> = labels.iter().collect();
        sorted_labels.sort_by(|a, b| {
            a.order
                .total_cmp(&b.order)
                .then_with(|| key(&a.name).cmp(&key(&b.name)))
                .then_with(|| a.id.cmp(&b.id))
        });
        let mut label_names: HashMap<String, Vec<&str>> = HashMap::new();
        for label in labels {
            label_names
                .entry(key(&label.name))
                .or_default()
                .push(&label.id);
        }

        Self {
            clock,
            projects: projects_ranked,
            project_names,
            project_children,
            sections: sorted_sections
                .into_iter()
                .enumerate()
                .map(|(rank, section)| (section.id.as_str(), (section, rank)))
                .collect(),
            section_names,
            labels: sorted_labels
                .into_iter()
                .enumerate()
                .map(|(rank, label)| (label.id.as_str(), (label, rank)))
                .collect(),
            label_names,
            parents: tasks
                .iter()
                .filter_map(|task| task.parent_id.as_deref())
                .collect(),
            spent: HashMap::new(),
        }
    }

    /// Adds the time spent on each task, for `spent over:`, `over estimate` and sorting by
    /// time spent. Without it every task has spent nothing. Running timers count up to `now`.
    #[must_use]
    pub fn with_time(mut self, tasks: &[Task], entries: &[TimeEntry], now: Timestamp) -> Self {
        self.spent = crate::time::totals(tasks, entries, now)
            .into_iter()
            .map(|(id, total)| (id, total.total))
            .collect();
        self
    }

    /// Milliseconds spent on the task and its subtasks (see `with_time`).
    pub fn spent(&self, id: &str) -> i64 {
        self.spent.get(id).copied().unwrap_or_default()
    }

    /// Ids of the projects with this name (any case; `inbox` also finds the Inbox), and with
    /// `subprojects` every project inside them.
    pub fn project_ids(&self, name: &str, subprojects: bool) -> HashSet<&'a str> {
        let mut found: HashSet<&'a str> = HashSet::new();
        let mut stack: Vec<&'a str> = self
            .project_names
            .get(&key(name))
            .cloned()
            .unwrap_or_default();
        while let Some(id) = stack.pop() {
            if found.insert(id)
                && subprojects
                && let Some(children) = self.project_children.get(id)
            {
                stack.extend(children);
            }
        }
        found
    }

    /// Ids of the sections with this name in any project.
    pub fn section_ids(&self, name: &str) -> HashSet<&'a str> {
        self.section_names
            .get(&key(name))
            .into_iter()
            .flatten()
            .copied()
            .collect()
    }

    /// Ids of the labels with this name.
    pub fn label_ids(&self, name: &str) -> HashSet<&'a str> {
        self.label_names
            .get(&key(name))
            .into_iter()
            .flatten()
            .copied()
            .collect()
    }

    /// The project and its position in the sidebar (depth first).
    pub fn project(&self, id: &str) -> Option<(&'a Project, usize)> {
        self.projects.get(id).copied()
    }

    /// The section and its position (by project, then order within it).
    pub fn section(&self, id: &str) -> Option<(&'a Section, usize)> {
        self.sections.get(id).copied()
    }

    pub fn label(&self, id: &str) -> Option<&'a Label> {
        self.labels.get(id).map(|(label, _)| *label)
    }

    /// The label's position by order, then name.
    pub fn label_rank(&self, id: &str) -> Option<usize> {
        self.labels.get(id).map(|(_, rank)| *rank)
    }

    /// True when some task names `id` as its parent.
    pub fn has_subtasks(&self, id: &str) -> bool {
        self.parents.contains(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::date;

    #[test]
    fn counts_days_from_the_epoch() {
        assert_eq!(epoch_days(date(1970, 1, 1)), 0);
        assert_eq!(epoch_days(date(1969, 12, 31)), -1);
        assert_eq!(epoch_days(date(2000, 3, 1)), 11_017);
        assert_eq!(
            epoch_days(date(2028, 2, 29)) + 1,
            epoch_days(date(2028, 3, 1))
        );
    }

    #[test]
    fn midnight_moves_with_the_offset() {
        let clock = Clock {
            today: date(1970, 1, 2),
            now: Time::midnight(),
            offset_minutes: 60,
        };
        assert_eq!(clock.midnight(date(1970, 1, 2)), DAY_MILLIS - 3_600_000);
    }
}
