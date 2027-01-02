//! Running a tool: parse the caller's records, apply domain rules, and hand back the writes.

use std::collections::HashSet;

use jiff::Timestamp as Instant;
use jiff::civil::{Date, DateTime};
use jiff::tz::Offset;
use serde::Serialize;
use serde_json::{Value, json};
use taskies_domain::defaults::{Layers, Typed};
use taskies_domain::deletion::{self, DeletionError, DeletionKind, PlannedDeletion};
use taskies_domain::filter::{self, Clock, Context, Sort, SortKey};
use taskies_domain::quickadd::{self, Options};
use taskies_domain::sync::INBOX_ID;
use taskies_domain::{
    NewLabel, Placement, Project, Recurrence, Task, TaskPatch, defaults, tree, views,
};

use crate::args;
use crate::data::Data;
use crate::error::ToolError;
use crate::record::{Put, Record};
use crate::view;

/// Most tasks a search returns when the caller gives no limit.
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;

/// What a tool returns: text for the model and structured content for programs.
#[derive(Clone, Debug, PartialEq)]
pub struct Output {
    pub text: String,
    pub data: Value,
}

impl Output {
    pub(crate) fn new(text: impl Into<String>, data: Value) -> Self {
        Self {
            text: text.into(),
            data,
        }
    }
}

/// Runs the tool `name` on the user's `records` at `now` (UTC milliseconds); `ids` makes the
/// ids of new records. Returns the output and the writes to store, in order, or `Ok(None)` for
/// an unknown tool. A failed call writes nothing.
pub fn call(
    records: &[Record],
    name: &str,
    arguments: Value,
    now: i64,
    ids: &mut dyn FnMut() -> String,
) -> Result<Option<(Output, Vec<Put>)>, ToolError> {
    run_call(records, name, arguments, now, ids, true)
}

/// Runs a tool on a server account. The device Inbox stays local.
pub fn call_synced(
    records: &[Record],
    name: &str,
    arguments: Value,
    now: i64,
    ids: &mut dyn FnMut() -> String,
) -> Result<Option<(Output, Vec<Put>)>, ToolError> {
    run_call(records, name, arguments, now, ids, false)
}

fn run_call(
    records: &[Record],
    name: &str,
    arguments: Value,
    now: i64,
    ids: &mut dyn FnMut() -> String,
    local_inbox: bool,
) -> Result<Option<(Output, Vec<Put>)>, ToolError> {
    let mut run = Run {
        data: Data::parse(records),
        now,
        ids,
        puts: Vec::new(),
    };
    let output = match name {
        "list_projects" => {
            args::parse::<args::Empty>(arguments)?;
            run.projects()
        }
        "list_labels" => {
            args::parse::<args::Empty>(arguments)?;
            run.labels()
        }
        "search_tasks" => run.search(args::parse(arguments)?)?,
        "get_task" => run.get(args::parse(arguments)?)?,
        "add_task" => run.add(args::parse(arguments)?, local_inbox)?,
        "update_task" => run.update(args::parse(arguments)?)?,
        "complete_task" => run.complete(args::parse(arguments)?)?,
        "reopen_task" => run.reopen(args::parse(arguments)?)?,
        "delete_task" => run.delete(args::parse(arguments)?)?,
        "update_tasks" => run.update_many(args::parse(arguments)?)?,
        "add_project" => run.add_project(args::parse(arguments)?)?,
        "update_project" => run.update_project(args::parse(arguments)?)?,
        "delete_project" => run.delete_project(args::parse(arguments)?)?,
        "add_section" => run.add_section(args::parse(arguments)?)?,
        "update_section" => run.update_section(args::parse(arguments)?)?,
        "delete_section" => run.delete_section(args::parse(arguments)?)?,
        "add_label" => run.add_label(args::parse(arguments)?)?,
        "update_label" => run.update_label(args::parse(arguments)?)?,
        "delete_label" => run.delete_label(args::parse(arguments)?)?,
        "list_filters" => {
            args::parse::<args::Empty>(arguments)?;
            run.filters()
        }
        "add_filter" => run.add_filter(args::parse(arguments)?)?,
        "update_filter" => run.update_filter(args::parse(arguments)?)?,
        "delete_filter" => run.delete_filter(args::parse(arguments)?)?,
        "list_time_entries" => run.entries(args::parse(arguments)?)?,
        "add_time_entry" => run.add_entry(args::parse(arguments)?)?,
        "start_timer" => run.start_timer(args::parse(arguments)?)?,
        "stop_timer" => run.stop_timer(args::parse(arguments)?)?,
        "delete_time_entry" => run.delete_entry(args::parse(arguments)?)?,
        "list_attachments" => run.attachments(args::parse(arguments)?)?,
        "get_today" => {
            let args::Empty { utc_offset_minutes } = args::parse(arguments)?;
            run.view(utc_offset_minutes, "Due today or overdue", views::today)?
        }
        "get_overdue" => {
            let args::Empty { utc_offset_minutes } = args::parse(arguments)?;
            run.view(utc_offset_minutes, "Overdue", views::overdue)?
        }
        "get_upcoming" => {
            let args::Upcoming {
                days,
                utc_offset_minutes,
            } = args::parse(arguments)?;
            let days = days.unwrap_or(7).clamp(1, 365);
            run.view(utc_offset_minutes, "Upcoming", move |task, day| {
                views::upcoming(task, day, days)
            })?
        }
        _ => return Ok(None),
    };
    Ok(Some((output, run.puts)))
}

/// The user's wall clock for one call.
pub(crate) struct Moment {
    pub clock: Clock,
    pub local: DateTime,
}

/// One call: the parsed records and the writes made so far.
pub(crate) struct Run<'a> {
    pub data: Data,
    pub now: i64,
    pub ids: &'a mut dyn FnMut() -> String,
    pub puts: Vec<Put>,
}

pub(crate) fn put<T: Serialize>(
    kind: &str,
    id: &str,
    value: &T,
    now: i64,
) -> Result<Put, ToolError> {
    let json = serde_json::to_value(value)
        .map_err(|error| ToolError::internal("mcp.record.serialize", error))?;
    Ok(Put {
        kind: kind.to_owned(),
        id: id.to_owned(),
        data: Some(json),
        updated_at: now,
    })
}

/// The delete of one record.
pub(crate) fn gone(kind: &str, id: String, now: i64) -> Put {
    Put {
        kind: kind.to_owned(),
        id,
        data: None,
        updated_at: now,
    }
}

pub(crate) fn put_tasks(tasks: &[Task], now: i64) -> Result<Vec<Put>, ToolError> {
    tasks
        .iter()
        .map(|task| put("tasks", &task.id, task, now))
        .collect()
}

fn order() -> [Sort; 3] {
    [
        Sort::ascending(SortKey::Due),
        Sort::ascending(SortKey::Priority),
        Sort::ascending(SortKey::Title),
    ]
}

impl Run<'_> {
    pub(crate) fn moment(&self, offset: Option<i32>) -> Result<Moment, ToolError> {
        let offset = offset.unwrap_or(0);
        if !(-14 * 60..=14 * 60).contains(&offset) {
            return Err(
                ToolError::validation("utcOffsetMinutes must be between -840 and 840.")
                    .with_field("utcOffsetMinutes"),
            );
        }
        let local_ms = self.now + i64::from(offset) * 60_000;
        let instant = Instant::from_millisecond(local_ms)
            .map_err(|error| ToolError::internal("mcp.clock.range", error))?;
        let local = Offset::UTC.to_datetime(instant);
        Ok(Moment {
            clock: Clock {
                today: local.date(),
                now: local.time(),
                offset_minutes: offset,
            },
            local,
        })
    }

    fn projects(&self) -> Output {
        let data = &self.data;
        let mut text = format!("Projects: {}", data.projects.len());
        let mut items = Vec::new();
        for project in &data.projects {
            let sections: Vec<Value> = data
                .sections
                .iter()
                .filter(|section| section.project_id == project.id)
                .map(|section| json!({ "id": section.id, "name": section.name }))
                .collect();
            text.push_str(&format!(
                "\n- {}{} [id: {}]",
                project.name,
                if project.inbox { " (inbox)" } else { "" },
                project.id
            ));
            items.push(json!({
                "id": project.id,
                "name": project.name,
                "parentId": project.parent_id,
                "color": project.color,
                "inbox": project.inbox,
                "sections": sections,
            }));
        }
        Output::new(text, json!({ "projects": items }))
    }

    fn labels(&self) -> Output {
        let data = &self.data;
        let mut text = format!("Labels: {}", data.labels.len());
        let mut items = Vec::new();
        for label in &data.labels {
            text.push_str(&format!("\n- @{} [id: {}]", label.name, label.id));
            items.push(json!({ "id": label.id, "name": label.name, "color": label.color }));
        }
        Output::new(text, json!({ "labels": items }))
    }

    fn search(&self, input: args::Search) -> Result<Output, ToolError> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let data = &self.data;
        let context = Context::new(
            moment.clock,
            &data.projects,
            &data.sections,
            &data.labels,
            &data.tasks,
        );
        let query = input
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty());
        let mut ids: Vec<String> = match query {
            Some(query) => {
                let filters = filter::parse(query).map_err(|error| {
                    ToolError::validation(format!("The filter query is invalid: {error}."))
                        .with_field("query")
                })?;
                let mut seen = HashSet::new();
                filter::select(&filters, &data.tasks, &context)
                    .into_iter()
                    .flatten()
                    .filter(|id| seen.insert(id.clone()))
                    .collect()
            }
            None => data
                .tasks
                .iter()
                .filter(|task| !task.is_completed())
                .map(|task| task.id.clone())
                .collect(),
        };
        if let Some(text) = input.text.as_deref().filter(|t| !t.trim().is_empty()) {
            // The text search covers open tasks only, like the app's search box.
            let hits: HashSet<String> = filter::search(text, &data.tasks, &context)
                .into_iter()
                .collect();
            ids.retain(|id| hits.contains(id));
        }
        let wanted: HashSet<&String> = ids.iter().collect();
        let mut found: Vec<&Task> = data
            .tasks
            .iter()
            .filter(|task| wanted.contains(&task.id))
            .collect();
        filter::sort(&mut found, &order(), &context);
        let limit = input.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let total = found.len();
        found.truncate(limit);
        let (mut text, mut value) = view::list("Tasks found", &found, data);
        if total > found.len() {
            text.push_str(&format!(
                "\n(Showing {} of {total}; narrow the search.)",
                found.len()
            ));
            value["total"] = json!(total);
        }
        Ok(Output::new(text, value))
    }

    fn get(&self, input: args::Id) -> Result<Output, ToolError> {
        let data = &self.data;
        let task = data.task(&input.id)?;
        let subtasks: Vec<&Task> = data
            .tasks
            .iter()
            .filter(|child| child.parent_id.as_deref() == Some(task.id.as_str()))
            .collect();
        let mut text = view::line(task, data);
        if !task.notes.is_empty() {
            text.push_str(&format!("\nNotes: {}", task.notes));
        }
        for child in &subtasks {
            text.push_str(&format!("\n  {}", view::line(child, data)));
        }
        let mut value = view::task(task, data);
        value["subtasks"] = json!(
            subtasks
                .iter()
                .map(|child| view::task(child, data))
                .collect::<Vec<_>>()
        );
        Ok(Output::new(text, json!({ "task": value })))
    }

    fn check_add_destination(
        &self,
        project: &str,
        section: Option<&String>,
        local_inbox: bool,
    ) -> Result<(), ToolError> {
        if !local_inbox
            && (project == INBOX_ID
                || self
                    .data
                    .project(project)
                    .is_none_or(|project| project.inbox))
        {
            return Err(ToolError::validation(
                "Choose a synced project with list_projects, then retry with projectId or #Project. The Inbox is local to the app.",
            )
            .with_field("projectId"));
        }
        if let Some(section) = section
            && !self
                .data
                .sections
                .iter()
                .any(|item| item.id == *section && item.project_id == project)
        {
            return Err(ToolError::validation(format!(
                "sectionId does not match a section of that project: {section}."
            ))
            .with_field("sectionId"));
        }
        Ok(())
    }

    fn add(&mut self, input: args::Add, local_inbox: bool) -> Result<Output, ToolError> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let now = self.now;

        for (field, id) in [
            ("projectId", &input.project_id),
            ("parentId", &input.parent_id),
        ] {
            let missing = match (field, id) {
                ("projectId", Some(id)) => id != INBOX_ID && self.data.project(id).is_none(),
                ("parentId", Some(id)) => self.data.tasks.iter().all(|task| task.id != *id),
                _ => false,
            };
            if missing {
                return Err(ToolError::validation(format!(
                    "{field} does not match anything: {}.",
                    id.as_deref().unwrap_or_default()
                ))
                .with_field(field));
            }
        }

        let target = input.project_id.clone().or_else(|| {
            let parent = input.parent_id.as_deref()?;
            self.data
                .tasks
                .iter()
                .find(|task| task.id == parent)
                .map(|task| task.project_id.clone())
        });
        let parsed = quickadd::parse(
            &input.text,
            self.data.catalog(),
            &Options {
                today: moment.clock.today,
                now: moment.clock.now,
                project_id: target.as_deref(),
                ignore: &[],
                joined_projects: &self.data.joined_projects,
            },
        );
        if target.is_none() && !parsed.project_choices.is_empty() {
            let choices: Vec<_> = parsed
                .project_choices
                .iter()
                .filter_map(|id| self.data.project(id))
                .map(|project| {
                    json!({
                        "projectId": project.id,
                        "name": project.name,
                        "shared": self.data.joined_projects.contains(&project.id),
                    })
                })
                .collect();
            return Ok(Output::new(
                "More than one list matches. Ask which list to use, then call add_task with its projectId.",
                json!({ "projectChoices": choices }),
            ));
        }

        if local_inbox {
            for project in &mut self.data.projects {
                project.inbox = project.id == INBOX_ID;
            }
            if self.data.project(INBOX_ID).is_none() {
                let inbox = Project::inbox(INBOX_ID.to_owned(), now);
                self.puts.push(put("projects", &inbox.id, &inbox, now)?);
                self.data.projects.push(inbox);
            }
        }

        let mut typed = Typed {
            project_id: target,
            section_id: input.section_id.clone(),
            parent_id: input.parent_id.clone(),
            notes: input.notes.clone(),
            priority: input.priority,
            ..Typed::default()
        };
        if let Some(due) = &input.due {
            typed.due = Some(Some(args::due("due", due)?));
        }
        let layers = Layers {
            global: self.data.defaults.clone(),
            parsed: parsed.fields,
            typed,
            ..Layers::default()
        };
        let mut new = defaults::resolve(&layers, self.data.catalog(), moment.clock.today);
        self.check_add_destination(&new.project_id, input.section_id.as_ref(), local_inbox)?;
        if let Some(names) = &input.labels {
            new.labels = self.label_ids(names)?;
        }
        for name in &parsed.new_labels {
            for id in self.label_ids(std::slice::from_ref(name))? {
                if !new.labels.contains(&id) {
                    new.labels.push(id);
                }
            }
        }
        new.order = self
            .data
            .tasks
            .iter()
            .filter(|task| task.project_id == new.project_id && task.parent_id == new.parent_id)
            .map(|task| task.order)
            .fold(0.0, f64::max)
            + 1.0;
        let parent = new.parent_id.clone();
        let section = new.section_id.clone();
        let project = new.project_id.clone();
        let order = new.order;
        let mut task = new.create((self.ids)(), now)?;
        if let Some(parent) = parent {
            // The subtask rules (same project and section, depth) live in `tree::place`.
            let mut all = self.data.tasks.clone();
            all.push(task.clone());
            let placed = tree::place(
                &all,
                &task.id,
                Placement {
                    project_id: project,
                    section_id: section,
                    parent_id: Some(parent),
                    order: Some(order),
                },
                now,
            )?;
            if let Some(first) = placed.into_iter().next() {
                task = first;
            }
        }
        self.puts.push(put("tasks", &task.id, &task, now)?);
        self.data.tasks.push(task.clone());
        let text = format!("Added: {}", view::line(&task, &self.data));
        Ok(Output::new(
            text,
            json!({ "task": view::task(&task, &self.data) }),
        ))
    }

    /// Label ids for `names` (matched ignoring case), creating the labels that do not exist.
    pub(crate) fn label_ids(&mut self, names: &[String]) -> Result<Vec<String>, ToolError> {
        let mut ids = Vec::new();
        for name in names {
            let wanted = name.trim().trim_start_matches('@').to_lowercase();
            let found = self
                .data
                .labels
                .iter()
                .find(|label| label.name.to_lowercase() == wanted)
                .map(|label| label.id.clone());
            let id = if let Some(id) = found {
                id
            } else {
                let order = self
                    .data
                    .labels
                    .iter()
                    .map(|label| label.order)
                    .fold(0.0, f64::max)
                    + 1.0;
                let label = NewLabel {
                    name: name.trim_start_matches('@').to_owned(),
                    color: None,
                    order,
                }
                .create((self.ids)(), self.now)?;
                self.puts.push(put("labels", &label.id, &label, self.now)?);
                let id = label.id.clone();
                self.data.labels.push(label);
                id
            };
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        Ok(ids)
    }

    pub(crate) fn update(&mut self, input: args::Update) -> Result<Output, ToolError> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let now = self.now;
        let mut task = self.data.task(&input.id)?.clone();

        let labels = match &input.labels {
            Some(names) => Some(self.label_ids(names)?),
            None => None,
        };
        task.apply(
            TaskPatch {
                title: input.title.clone(),
                notes: input.notes.clone(),
                due: args::nullable_due("due", input.due.clone())?,
                start: args::nullable_due("start", input.start.clone())?,
                priority: input.priority,
                labels,
                estimate_minutes: input.estimate_minutes,
                reminders: input.reminders.clone(),
                reminder_mode: input.reminder_mode,
                ..TaskPatch::default()
            },
            now,
        )?;
        if let Some(recurrence) = input.recurrence {
            task.set_recurrence(
                recurrence.map(|repeat| Recurrence {
                    rule: repeat.rule,
                    from_completion: repeat.from_completion,
                }),
                moment.clock.today,
                now,
            )?;
        }

        let moves =
            input.project_id.is_some() || input.section_id.is_some() || input.parent_id.is_some();
        let mut changed = vec![task.clone()];
        if moves {
            let project_id = input
                .project_id
                .clone()
                .unwrap_or_else(|| task.project_id.clone());
            if self.data.project(&project_id).is_none() {
                return Err(ToolError::validation(format!(
                    "projectId does not match a project: {project_id}."
                ))
                .with_field("projectId"));
            }
            let section_id = match &input.section_id {
                Some(section) => section.clone(),
                // Moving to another project drops the old section.
                None if project_id != task.project_id => None,
                None => task.section_id.clone(),
            };
            if let Some(section) = &section_id
                && !self
                    .data
                    .sections
                    .iter()
                    .any(|item| item.id == *section && item.project_id == project_id)
            {
                return Err(ToolError::validation(format!(
                    "sectionId does not match a section of that project: {section}."
                ))
                .with_field("sectionId"));
            }
            let parent_id = match &input.parent_id {
                Some(parent) => parent.clone(),
                None => task.parent_id.clone(),
            };
            if let Some(parent) = parent_id.as_deref().and_then(|id| self.data.task(id).ok())
                && ((input.project_id.is_some() && parent.project_id != project_id)
                    || (input.section_id.is_some() && parent.section_id != section_id))
            {
                return Err(ToolError::validation(
                    "The parent is in a different project or section. Set parentId: null to detach the task, or select a parent in the destination.",
                )
                .with_field("parentId"));
            }
            let mut all = self.data.tasks.clone();
            if let Some(slot) = all.iter_mut().find(|item| item.id == task.id) {
                *slot = task.clone();
            }
            changed = tree::place(
                &all,
                &task.id,
                Placement {
                    project_id,
                    section_id,
                    parent_id,
                    order: None,
                },
                now,
            )?;
        }
        self.puts.extend(put_tasks(&changed, now)?);
        if let Some(first) = changed.first() {
            task = first.clone();
            if let Some(slot) = self.data.tasks.iter_mut().find(|item| item.id == task.id) {
                *slot = task.clone();
            }
        }
        let text = format!("Updated: {}", view::line(&task, &self.data));
        Ok(Output::new(
            text,
            json!({ "task": view::task(&task, &self.data) }),
        ))
    }

    fn complete(&mut self, input: args::Complete) -> Result<Output, ToolError> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let now = self.now;
        let data = &self.data;
        let before = data.task(&input.id)?.clone();
        let completion = if input.forever {
            tree::complete_forever(&data.tasks, &input.id, now, moment.local)?
        } else {
            tree::complete(&data.tasks, &input.id, now, moment.local)?
        };
        if completion.changed.is_empty() {
            return Ok(Output::new(
                format!("Already completed: {}", before.title),
                json!({ "task": view::task(&before, data), "rescheduled": null }),
            ));
        }
        let puts = put_tasks(&completion.changed, now)?;
        let task = completion
            .changed
            .iter()
            .find(|task| task.id == input.id)
            .unwrap_or(&before);
        let text = match completion.rescheduled {
            Some(due) => format!(
                "Repeating task moved to its next date {}: {}",
                due.date,
                view::line(task, data)
            ),
            None => format!(
                "Completed {} task(s): {}",
                completion.changed.len(),
                before.title
            ),
        };
        let output = Output::new(
            text,
            json!({
                "task": view::task(task, data),
                "rescheduled": completion.rescheduled,
                "changed": completion.changed.iter().map(|task| &task.id).collect::<Vec<_>>(),
            }),
        );
        self.puts.extend(puts);
        Ok(output)
    }

    fn reopen(&mut self, input: args::Id) -> Result<Output, ToolError> {
        self.moment(None)?;
        let now = self.now;
        let data = &self.data;
        let before = data.task(&input.id)?.clone();
        let changed = tree::reopen(&data.tasks, &input.id, now)?;
        if changed.is_empty() {
            return Ok(Output::new(
                format!("Already open: {}", before.title),
                json!({ "task": view::task(&before, data) }),
            ));
        }
        let puts = put_tasks(&changed, now)?;
        let task = changed
            .iter()
            .find(|task| task.id == input.id)
            .unwrap_or(&before);
        let output = Output::new(
            format!("Reopened: {}", view::line(task, data)),
            json!({ "task": view::task(task, data) }),
        );
        self.puts.extend(puts);
        Ok(output)
    }

    pub(crate) fn delete_records(
        &mut self,
        kind: DeletionKind,
        id: &str,
    ) -> Result<PlannedDeletion, ToolError> {
        let plan =
            deletion::plan(self.data.deletion_data(), kind, id, self.now).map_err(|error| {
                match error {
                    DeletionError::Missing(_) => {
                        let name = match kind {
                            DeletionKind::Task => "Task",
                            DeletionKind::Section => "Section",
                            DeletionKind::Project => "Project",
                            DeletionKind::Label => "Label",
                            DeletionKind::Filter => "Filter",
                        };
                        ToolError::not_found(name, id)
                    }
                    DeletionError::Inbox => ToolError::rule(error.to_string(), "INBOX"),
                    DeletionError::SharedProject => {
                        ToolError::rule(error.to_string(), "SHARED_PROJECT")
                    }
                    DeletionError::Invalid(error) => error.into(),
                }
            })?;
        let mut puts = put_tasks(&plan.changed_tasks, self.now)?;
        puts.extend(
            plan.deleted
                .records()
                .map(|(kind, id)| gone(kind.as_str(), id.to_owned(), self.now)),
        );
        self.puts.extend(puts);
        Ok(plan)
    }

    fn delete(&mut self, input: args::Id) -> Result<Output, ToolError> {
        self.moment(None)?;
        let plan = self.delete_records(DeletionKind::Task, &input.id)?;
        Ok(Output::new(
            format!(
                "Deleted {} task(s): {}",
                plan.deleted.tasks.len(),
                plan.name
            ),
            json!({ "deleted": plan.deleted.tasks }),
        ))
    }

    fn view(
        &self,
        offset: Option<i32>,
        heading: &str,
        keep: impl Fn(&Task, Date) -> bool,
    ) -> Result<Output, ToolError> {
        let moment = self.moment(offset)?;
        let data = &self.data;
        let context = Context::new(
            moment.clock,
            &data.projects,
            &data.sections,
            &data.labels,
            &data.tasks,
        );
        let mut found: Vec<&Task> = data
            .tasks
            .iter()
            .filter(|task| keep(task, moment.clock.today))
            .collect();
        filter::sort(&mut found, &order(), &context);
        let (text, mut value) = view::list(heading, &found, data);
        value["today"] = json!(moment.clock.today.to_string());
        Ok(Output::new(text, value))
    }
}
