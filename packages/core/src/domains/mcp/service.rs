//! The tool service: loads the caller's records, applies domain rules, and writes the changes
//! back through the sync path.

use std::collections::HashMap;
use std::sync::Arc;

use jiff::Timestamp as Instant;
use jiff::civil::{Date, DateTime};
use jiff::tz::Offset;
use serde::Serialize;
use serde_json::{Value, json};
use taskies_domain::defaults::{Catalog, Layers, Typed};
use taskies_domain::filter::{self, Clock, Context, Sort, SortKey};
use taskies_domain::quickadd::{self, Options};
use taskies_domain::{
    Label, NewLabel, Placement, Project, Recurrence, Section, Task, TaskDefaults, TaskPatch, tree,
    views,
};
use uuid::Uuid;

use crate::domains::mcp::specs::{Tool, tools};
use crate::domains::mcp::{args, view};
use crate::domains::sync::{Change, Kind, Record, SyncService, keyring_enabled};
use crate::ports::clock::{Clock as Now, IdSource};
use crate::shared::errors::{DomainError, DomainResult};

/// What every tool answers for a user with end-to-end encryption on (`docs/e2ee.md`).
pub const ENCRYPTED: &str = "Your data is end-to-end encrypted, so the server cannot read it. Use Taskies on your device instead.";
/// Rule code of [`ENCRYPTED`].
pub const ENCRYPTED_CODE: &str = "END_TO_END_ENCRYPTED";

/// Most tasks a search returns when the caller gives no limit.
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;

/// What a tool returns: text for the model and structured content for programs.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolOutput {
    pub text: String,
    pub data: Value,
}

impl ToolOutput {
    fn new(text: impl Into<String>, data: Value) -> Self {
        Self {
            text: text.into(),
            data,
        }
    }
}

/// The records of one user, parsed, with the `seq` each had when read.
pub struct Data {
    pub projects: Vec<Project>,
    pub sections: Vec<Section>,
    pub labels: Vec<Label>,
    pub tasks: Vec<Task>,
    defaults: TaskDefaults,
    seqs: HashMap<(Kind, String), i64>,
    /// Time entries and attachments as `(kind, id, task id)`: deleted with their task.
    owned: Vec<(Kind, String, String)>,
}

impl Data {
    fn parse(records: Vec<Record>) -> Self {
        let mut data = Self {
            projects: Vec::new(),
            sections: Vec::new(),
            labels: Vec::new(),
            tasks: Vec::new(),
            defaults: TaskDefaults::default(),
            seqs: HashMap::new(),
            owned: Vec::new(),
        };
        for record in records {
            let Some(value) = record.data else { continue };
            data.seqs
                .insert((record.kind, record.id.clone()), record.seq);
            match record.kind {
                Kind::Projects => push(&mut data.projects, value),
                Kind::Sections => push(&mut data.sections, value),
                Kind::Labels => push(&mut data.labels, value),
                Kind::Tasks => push(&mut data.tasks, value),
                Kind::TimeEntries | Kind::Attachments => {
                    if let Some(task) = value.get("taskId").and_then(Value::as_str) {
                        data.owned
                            .push((record.kind, record.id.clone(), task.to_owned()));
                    }
                }
                Kind::Settings if record.id == "settings" => {
                    if let Some(defaults) = value
                        .get("defaults")
                        .and_then(|defaults| serde_json::from_value(defaults.clone()).ok())
                    {
                        data.defaults = defaults;
                    }
                }
                _ => {}
            }
        }
        data
    }

    pub fn project(&self, id: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.id == id)
    }

    fn task(&self, id: &str) -> DomainResult<&Task> {
        self.tasks
            .iter()
            .find(|task| task.id == id)
            .ok_or_else(|| DomainError::not_found("Task", id))
    }

    fn catalog(&self) -> Catalog<'_> {
        Catalog {
            projects: &self.projects,
            sections: &self.sections,
            labels: &self.labels,
        }
    }
}

fn push<T: serde::de::DeserializeOwned>(items: &mut Vec<T>, value: Value) {
    if let Ok(item) = serde_json::from_value(value) {
        items.push(item);
    }
}

/// The user's wall clock for one call.
struct Moment {
    now: i64,
    clock: Clock,
    local: DateTime,
}

pub struct McpService {
    sync: Arc<SyncService>,
    clock: Arc<dyn Now>,
    ids: Arc<dyn IdSource>,
}

impl McpService {
    pub fn new(sync: Arc<SyncService>, clock: Arc<dyn Now>, ids: Arc<dyn IdSource>) -> Self {
        Self { sync, clock, ids }
    }

    pub fn tools(&self) -> Vec<Tool> {
        tools()
    }

    /// Runs a tool for `user`. An unknown tool is `Ok(None)`, so the caller can answer with a
    /// protocol error; every other failure is a `DomainError` whose message the client can show.
    pub async fn call(
        &self,
        user: Uuid,
        name: &str,
        arguments: Value,
    ) -> DomainResult<Option<ToolOutput>> {
        let output = match name {
            "list_projects" => {
                args::parse::<args::Empty>(arguments)?;
                self.projects(user).await?
            }
            "list_labels" => {
                args::parse::<args::Empty>(arguments)?;
                self.labels(user).await?
            }
            "search_tasks" => self.search(user, args::parse(arguments)?).await?,
            "get_task" => self.get(user, args::parse(arguments)?).await?,
            "add_task" => self.add(user, args::parse(arguments)?).await?,
            "update_task" => self.update(user, args::parse(arguments)?).await?,
            "complete_task" => self.complete(user, args::parse(arguments)?).await?,
            "reopen_task" => self.reopen(user, args::parse(arguments)?).await?,
            "delete_task" => self.delete(user, args::parse(arguments)?).await?,
            "get_today" => {
                let args::Empty { utc_offset_minutes } = args::parse(arguments)?;
                self.view(
                    user,
                    utc_offset_minutes,
                    "Due today or overdue",
                    views::today,
                )
                .await?
            }
            "get_overdue" => {
                let args::Empty { utc_offset_minutes } = args::parse(arguments)?;
                self.view(user, utc_offset_minutes, "Overdue", views::overdue)
                    .await?
            }
            "get_upcoming" => {
                let args::Upcoming {
                    days,
                    utc_offset_minutes,
                } = args::parse(arguments)?;
                let days = days.unwrap_or(7).clamp(1, 365);
                self.view(user, utc_offset_minutes, "Upcoming", move |task, day| {
                    views::upcoming(task, day, days)
                })
                .await?
            }
            _ => return Ok(None),
        };
        Ok(Some(output))
    }

    fn moment(&self, offset: Option<i32>) -> DomainResult<Moment> {
        let offset = offset.unwrap_or(0);
        if !(-14 * 60..=14 * 60).contains(&offset) {
            return Err(
                DomainError::validation("utcOffsetMinutes must be between -840 and 840.")
                    .with_field("utcOffsetMinutes"),
            );
        }
        let now = self.clock.now();
        let local_ms = now + i64::from(offset) * 60_000;
        let instant = Instant::from_millisecond(local_ms)
            .map_err(|error| DomainError::internal("mcp.clock.range", error))?;
        let local = Offset::UTC.to_datetime(instant);
        Ok(Moment {
            now,
            clock: Clock {
                today: local.date(),
                now: local.time(),
                offset_minutes: offset,
            },
            local,
        })
    }

    /// The user's records. Fails with [`ENCRYPTED`] when end-to-end encryption is on: the
    /// records are ciphertext, and a tool must never write plaintext next to them.
    async fn load(&self, user: Uuid) -> DomainResult<Data> {
        let records = self.sync.load(user).await?;
        if records
            .iter()
            .any(|record| record.kind == Kind::Keyring && keyring_enabled(record.data.as_ref()))
        {
            return Err(DomainError::business_rule(ENCRYPTED, ENCRYPTED_CODE));
        }
        Ok(Data::parse(records))
    }

    async fn save(&self, user: Uuid, changes: Vec<Change>) -> DomainResult<()> {
        if changes.is_empty() {
            return Ok(());
        }
        self.sync.write(user, changes).await.map(|_| ())
    }

    fn put<T: Serialize>(
        data: &Data,
        kind: Kind,
        id: &str,
        value: &T,
        now: i64,
    ) -> DomainResult<Change> {
        let json = serde_json::to_value(value)
            .map_err(|error| DomainError::internal("mcp.record.serialize", error))?;
        Ok(Change {
            kind: kind.as_str().to_owned(),
            id: id.to_owned(),
            data: Some(json),
            updated_at: now,
            base: data.seqs.get(&(kind, id.to_owned())).copied(),
        })
    }

    fn put_tasks(data: &Data, tasks: &[Task], now: i64) -> DomainResult<Vec<Change>> {
        tasks
            .iter()
            .map(|task| Self::put(data, Kind::Tasks, &task.id, task, now))
            .collect()
    }

    async fn projects(&self, user: Uuid) -> DomainResult<ToolOutput> {
        let data = self.load(user).await?;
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
        Ok(ToolOutput::new(text, json!({ "projects": items })))
    }

    async fn labels(&self, user: Uuid) -> DomainResult<ToolOutput> {
        let data = self.load(user).await?;
        let mut text = format!("Labels: {}", data.labels.len());
        let mut items = Vec::new();
        for label in &data.labels {
            text.push_str(&format!("\n- @{} [id: {}]", label.name, label.id));
            items.push(json!({ "id": label.id, "name": label.name, "color": label.color }));
        }
        Ok(ToolOutput::new(text, json!({ "labels": items })))
    }

    async fn search(&self, user: Uuid, input: args::Search) -> DomainResult<ToolOutput> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let data = self.load(user).await?;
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
                    DomainError::validation(format!("The filter query is invalid: {error}."))
                        .with_field("query")
                })?;
                let mut seen = std::collections::HashSet::new();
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
            let hits: std::collections::HashSet<String> =
                filter::search(text, &data.tasks, &context)
                    .into_iter()
                    .collect();
            ids.retain(|id| hits.contains(id));
        }
        let wanted: std::collections::HashSet<&String> = ids.iter().collect();
        let mut found: Vec<&Task> = data
            .tasks
            .iter()
            .filter(|task| wanted.contains(&task.id))
            .collect();
        filter::sort(
            &mut found,
            &[
                Sort::ascending(SortKey::Due),
                Sort::ascending(SortKey::Priority),
                Sort::ascending(SortKey::Title),
            ],
            &context,
        );
        let limit = input.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let total = found.len();
        found.truncate(limit);
        let (mut text, mut value) = view::list("Tasks found", &found, &data);
        if total > found.len() {
            text.push_str(&format!(
                "\n(Showing {} of {total}; narrow the search.)",
                found.len()
            ));
            value["total"] = json!(total);
        }
        Ok(ToolOutput::new(text, value))
    }

    async fn get(&self, user: Uuid, input: args::Id) -> DomainResult<ToolOutput> {
        let data = self.load(user).await?;
        let task = data.task(&input.id)?;
        let subtasks: Vec<&Task> = data
            .tasks
            .iter()
            .filter(|child| child.parent_id.as_deref() == Some(task.id.as_str()))
            .collect();
        let mut text = view::line(task, &data);
        if !task.notes.is_empty() {
            text.push_str(&format!("\nNotes: {}", task.notes));
        }
        for child in &subtasks {
            text.push_str(&format!("\n  {}", view::line(child, &data)));
        }
        let mut value = view::task(task, &data);
        value["subtasks"] = json!(
            subtasks
                .iter()
                .map(|child| view::task(child, &data))
                .collect::<Vec<_>>()
        );
        Ok(ToolOutput::new(text, json!({ "task": value })))
    }

    async fn add(&self, user: Uuid, input: args::Add) -> DomainResult<ToolOutput> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let mut data = self.load(user).await?;
        let mut changes = Vec::new();

        // A new account has no Inbox until a device makes one; the apps use the id `inbox`.
        if !data.projects.iter().any(|project| project.inbox) {
            let inbox = Project::inbox("inbox".to_owned(), moment.now);
            changes.push(Self::put(
                &data,
                Kind::Projects,
                &inbox.id,
                &inbox,
                moment.now,
            )?);
            data.projects.push(inbox);
        }

        for (field, id) in [
            ("projectId", &input.project_id),
            ("parentId", &input.parent_id),
        ] {
            let missing = match (field, id) {
                ("projectId", Some(id)) => data.project(id).is_none(),
                ("parentId", Some(id)) => data.tasks.iter().all(|task| task.id != *id),
                _ => false,
            };
            if missing {
                return Err(DomainError::validation(format!(
                    "{field} does not match anything: {}.",
                    id.as_deref().unwrap_or_default()
                ))
                .with_field(field));
            }
        }

        let parsed = quickadd::parse(
            &input.text,
            data.catalog(),
            &Options {
                today: moment.clock.today,
                now: moment.clock.now,
                project_id: input.project_id.as_deref(),
                ignore: &[],
            },
        );
        let mut typed = Typed {
            project_id: input.project_id.clone(),
            section_id: input.section_id.clone(),
            parent_id: input.parent_id.clone(),
            notes: input.notes.clone(),
            priority: input.priority,
            ..Typed::default()
        };
        if let Some(due) = &input.due {
            typed.due = Some(Some(args::due("due", due)?));
        }
        if let Some(names) = &input.labels {
            typed.labels = Some(self.label_ids(&mut data, names, &mut changes, moment.now)?);
        }
        let layers = Layers {
            global: data.defaults.clone(),
            parsed: parsed.fields,
            typed,
            ..Layers::default()
        };
        let mut new =
            taskies_domain::defaults::resolve(&layers, data.catalog(), moment.clock.today);
        for name in &parsed.new_labels {
            let ids = self.label_ids(
                &mut data,
                std::slice::from_ref(name),
                &mut changes,
                moment.now,
            )?;
            for id in ids {
                if !new.labels.contains(&id) {
                    new.labels.push(id);
                }
            }
        }
        new.order = data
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
        let mut task = new.create(self.ids.next(), moment.now)?;
        if let Some(parent) = parent {
            // The subtask rules (same project and section, depth) live in `tree::place`.
            let mut all = data.tasks.clone();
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
                moment.now,
            )?;
            if let Some(first) = placed.into_iter().next() {
                task = first;
            }
        }
        changes.push(Self::put(&data, Kind::Tasks, &task.id, &task, moment.now)?);
        self.save(user, changes).await?;
        data.tasks.push(task.clone());
        let text = format!("Added: {}", view::line(&task, &data));
        Ok(ToolOutput::new(
            text,
            json!({ "task": view::task(&task, &data) }),
        ))
    }

    /// Label ids for `names` (matched ignoring case), creating the labels that do not exist.
    fn label_ids(
        &self,
        data: &mut Data,
        names: &[String],
        changes: &mut Vec<Change>,
        now: i64,
    ) -> DomainResult<Vec<String>> {
        let mut ids = Vec::new();
        for name in names {
            let wanted = name.trim().trim_start_matches('@').to_lowercase();
            let found = data
                .labels
                .iter()
                .find(|label| label.name.to_lowercase() == wanted)
                .map(|label| label.id.clone());
            let id = match found {
                Some(id) => id,
                None => {
                    let order = data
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
                    .create(self.ids.next(), now)?;
                    changes.push(Self::put(data, Kind::Labels, &label.id, &label, now)?);
                    let id = label.id.clone();
                    data.labels.push(label);
                    id
                }
            };
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        Ok(ids)
    }

    async fn update(&self, user: Uuid, input: args::Update) -> DomainResult<ToolOutput> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let mut data = self.load(user).await?;
        let mut task = data.task(&input.id)?.clone();
        let mut changes = Vec::new();

        let labels = match &input.labels {
            Some(names) => Some(self.label_ids(&mut data, names, &mut changes, moment.now)?),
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
                ..TaskPatch::default()
            },
            moment.now,
        )?;
        if let Some(recurrence) = input.recurrence {
            task.set_recurrence(
                recurrence.map(|repeat| Recurrence {
                    rule: repeat.rule,
                    from_completion: repeat.from_completion,
                }),
                moment.clock.today,
                moment.now,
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
            if data.project(&project_id).is_none() {
                return Err(DomainError::validation(format!(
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
                && !data
                    .sections
                    .iter()
                    .any(|item| item.id == *section && item.project_id == project_id)
            {
                return Err(DomainError::validation(format!(
                    "sectionId does not match a section of that project: {section}."
                ))
                .with_field("sectionId"));
            }
            let parent_id = match &input.parent_id {
                Some(parent) => parent.clone(),
                None => task.parent_id.clone(),
            };
            let mut all = data.tasks.clone();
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
                moment.now,
            )?;
        }
        changes.extend(Self::put_tasks(&data, &changed, moment.now)?);
        self.save(user, changes).await?;
        if let Some(first) = changed.first() {
            task = first.clone();
            if let Some(slot) = data.tasks.iter_mut().find(|item| item.id == task.id) {
                *slot = task.clone();
            }
        }
        let text = format!("Updated: {}", view::line(&task, &data));
        Ok(ToolOutput::new(
            text,
            json!({ "task": view::task(&task, &data) }),
        ))
    }

    async fn complete(&self, user: Uuid, input: args::Complete) -> DomainResult<ToolOutput> {
        let moment = self.moment(input.utc_offset_minutes)?;
        let data = self.load(user).await?;
        let before = data.task(&input.id)?.clone();
        let completion = if input.forever {
            tree::complete_forever(&data.tasks, &input.id, moment.now, moment.local)?
        } else {
            tree::complete(&data.tasks, &input.id, moment.now, moment.local)?
        };
        if completion.changed.is_empty() {
            return Ok(ToolOutput::new(
                format!("Already completed: {}", before.title),
                json!({ "task": view::task(&before, &data), "rescheduled": null }),
            ));
        }
        self.save(
            user,
            Self::put_tasks(&data, &completion.changed, moment.now)?,
        )
        .await?;
        let task = completion
            .changed
            .iter()
            .find(|task| task.id == input.id)
            .unwrap_or(&before);
        let text = match completion.rescheduled {
            Some(due) => format!(
                "Repeating task moved to its next date {}: {}",
                due.date,
                view::line(task, &data)
            ),
            None => format!(
                "Completed {} task(s): {}",
                completion.changed.len(),
                before.title
            ),
        };
        Ok(ToolOutput::new(
            text,
            json!({
                "task": view::task(task, &data),
                "rescheduled": completion.rescheduled,
                "changed": completion.changed.iter().map(|task| &task.id).collect::<Vec<_>>(),
            }),
        ))
    }

    async fn reopen(&self, user: Uuid, input: args::Id) -> DomainResult<ToolOutput> {
        let moment = self.moment(None)?;
        let data = self.load(user).await?;
        let before = data.task(&input.id)?.clone();
        let changed = tree::reopen(&data.tasks, &input.id, moment.now)?;
        if changed.is_empty() {
            return Ok(ToolOutput::new(
                format!("Already open: {}", before.title),
                json!({ "task": view::task(&before, &data) }),
            ));
        }
        self.save(user, Self::put_tasks(&data, &changed, moment.now)?)
            .await?;
        let task = changed
            .iter()
            .find(|task| task.id == input.id)
            .unwrap_or(&before);
        Ok(ToolOutput::new(
            format!("Reopened: {}", view::line(task, &data)),
            json!({ "task": view::task(task, &data) }),
        ))
    }

    async fn delete(&self, user: Uuid, input: args::Id) -> DomainResult<ToolOutput> {
        let moment = self.moment(None)?;
        let data = self.load(user).await?;
        let title = data.task(&input.id)?.title.clone();
        let ids = tree::subtree(&data.tasks, &input.id);
        // Their time entries and attachments go with them, as on the devices.
        let owned = data
            .owned
            .iter()
            .filter(|(_, _, task)| ids.contains(task))
            .map(|(kind, id, _)| (*kind, id.clone()));
        let changes = ids
            .iter()
            .map(|id| (Kind::Tasks, id.clone()))
            .chain(owned)
            .map(|(kind, id)| Change {
                kind: kind.as_str().to_owned(),
                base: data.seqs.get(&(kind, id.clone())).copied(),
                id,
                data: None,
                updated_at: moment.now,
            })
            .collect();
        self.save(user, changes).await?;
        Ok(ToolOutput::new(
            format!("Deleted {} task(s): {title}", ids.len()),
            json!({ "deleted": ids }),
        ))
    }

    async fn view(
        &self,
        user: Uuid,
        offset: Option<i32>,
        heading: &str,
        keep: impl Fn(&Task, Date) -> bool,
    ) -> DomainResult<ToolOutput> {
        let moment = self.moment(offset)?;
        let data = self.load(user).await?;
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
        filter::sort(
            &mut found,
            &[
                Sort::ascending(SortKey::Due),
                Sort::ascending(SortKey::Priority),
                Sort::ascending(SortKey::Title),
            ],
            &context,
        );
        let (text, mut value) = view::list(heading, &found, &data);
        value["today"] = json!(moment.clock.today.to_string());
        Ok(ToolOutput::new(text, value))
    }
}
