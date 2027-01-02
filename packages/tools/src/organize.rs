//! Tools for everything around tasks: projects, sections, labels, saved filters, time entries
//! and attachments, plus bulk task changes. Rules come from `taskies-domain`; deleting a
//! container takes what it holds with it, as the apps do.

use serde_json::{Value, json};
use taskies_domain::{
    FilterInput, NewLabel, NewProject, NewSection, ProjectPatch, Timestamp, time, tree,
};

use crate::args;
use crate::call::{Output, Run, gone, put, put_tasks, removals};
use crate::error::ToolError;

/// Most tasks `update_tasks` changes in one call.
pub(crate) const BULK_LIMIT: usize = 100;

/// The order after every item of `orders`, as the apps place a new item last.
fn last(orders: impl Iterator<Item = f64>) -> f64 {
    orders.fold(0.0, |most, order| most.max(order + 1.0))
}

fn missing(field: &str, id: &str) -> ToolError {
    ToolError::validation(format!("{field} does not match anything: {id}.")).with_field(field)
}

impl Run<'_> {
    // --- Projects ---

    pub(crate) fn add_project(&mut self, input: args::NewProject) -> Result<Output, ToolError> {
        let now = self.now;
        let parent = match &input.parent_id {
            Some(id) => Some(
                self.data
                    .project(id)
                    .ok_or_else(|| missing("parentId", id))?
                    .clone(),
            ),
            None => None,
        };
        let order = last(
            self.data
                .projects
                .iter()
                .filter(|project| project.parent_id == input.parent_id)
                .map(|project| project.order),
        );
        let project = NewProject {
            name: input.name,
            parent_id: input.parent_id,
            color: input.color,
            order,
            // A sub-project lives in its parent's sync account.
            account: parent.and_then(|parent| parent.account),
        }
        .create((self.ids)(), now)?;
        self.puts.push(put("projects", &project.id, &project, now)?);
        Ok(Output::new(
            format!("Added project {} [id: {}]", project.name, project.id),
            json!({ "project": project }),
        ))
    }

    pub(crate) fn update_project(&mut self, input: args::EditProject) -> Result<Output, ToolError> {
        let now = self.now;
        let mut project = self
            .data
            .project(&input.id)
            .ok_or_else(|| ToolError::not_found("Project", &input.id))?
            .clone();
        if let Some(Some(parent)) = &input.parent_id {
            tree::check_project(&self.data.projects, &input.id, parent)?;
        }
        project.apply(
            ProjectPatch {
                name: input.name,
                parent_id: input.parent_id,
                color: input.color,
                order: input.order,
                defaults: None,
            },
            now,
        )?;
        self.puts.push(put("projects", &project.id, &project, now)?);
        Ok(Output::new(
            format!("Updated project {} [id: {}]", project.name, project.id),
            json!({ "project": project }),
        ))
    }

    pub(crate) fn delete_project(&mut self, input: args::Id) -> Result<Output, ToolError> {
        let now = self.now;
        let data = &self.data;
        let project = data
            .project(&input.id)
            .ok_or_else(|| ToolError::not_found("Project", &input.id))?;
        if project.inbox {
            return Err(ToolError::rule("The Inbox cannot be deleted.", "INBOX"));
        }
        let mut projects = tree::subprojects(&data.projects, &input.id);
        projects.insert(0, input.id.clone());
        if projects.iter().any(|id| data.joined_projects.contains(id)) {
            return Err(ToolError::rule(
                "Only the owner can delete a shared project.",
                "SHARED_PROJECT",
            ));
        }
        let sections: Vec<String> = data
            .sections
            .iter()
            .filter(|section| projects.contains(&section.project_id))
            .map(|section| section.id.clone())
            .collect();
        let tasks: Vec<String> = data
            .tasks
            .iter()
            .filter(|task| projects.contains(&task.project_id))
            .map(|task| task.id.clone())
            .collect();
        let name = project.name.clone();
        let mut puts = removals(&tasks, data, now);
        puts.extend(sections.iter().map(|id| gone("sections", id.clone(), now)));
        puts.extend(projects.iter().map(|id| gone("projects", id.clone(), now)));
        self.puts.extend(puts);
        Ok(Output::new(
            format!(
                "Deleted project {name} with {} sub-project(s), {} section(s) and {} task(s)",
                projects.len() - 1,
                sections.len(),
                tasks.len()
            ),
            json!({ "deleted": { "projects": projects, "sections": sections, "tasks": tasks } }),
        ))
    }

    // --- Sections ---

    pub(crate) fn add_section(&mut self, input: args::NewSection) -> Result<Output, ToolError> {
        let now = self.now;
        if self.data.project(&input.project_id).is_none() {
            return Err(missing("projectId", &input.project_id));
        }
        let order = last(
            self.data
                .sections
                .iter()
                .filter(|section| section.project_id == input.project_id)
                .map(|section| section.order),
        );
        let section = NewSection {
            project_id: input.project_id,
            name: input.name,
            order,
        }
        .create((self.ids)(), now)?;
        self.puts.push(put("sections", &section.id, &section, now)?);
        Ok(Output::new(
            format!("Added section {} [id: {}]", section.name, section.id),
            json!({ "section": section }),
        ))
    }

    pub(crate) fn update_section(&mut self, input: args::EditSection) -> Result<Output, ToolError> {
        let now = self.now;
        let mut section = self
            .data
            .sections
            .iter()
            .find(|section| section.id == input.id)
            .ok_or_else(|| ToolError::not_found("Section", &input.id))?
            .clone();
        if let Some(name) = &input.name {
            section.rename(name, now)?;
        }
        if let Some(order) = input.order {
            section.order = order;
            section.updated_at = now;
        }
        self.puts.push(put("sections", &section.id, &section, now)?);
        Ok(Output::new(
            format!("Updated section {} [id: {}]", section.name, section.id),
            json!({ "section": section }),
        ))
    }

    pub(crate) fn delete_section(&mut self, input: args::Id) -> Result<Output, ToolError> {
        let now = self.now;
        let data = &self.data;
        let section = data
            .sections
            .iter()
            .find(|section| section.id == input.id)
            .ok_or_else(|| ToolError::not_found("Section", &input.id))?;
        let tasks: Vec<String> = data
            .tasks
            .iter()
            .filter(|task| task.section_id.as_deref() == Some(input.id.as_str()))
            .map(|task| task.id.clone())
            .collect();
        let name = section.name.clone();
        let mut puts = removals(&tasks, data, now);
        puts.push(gone("sections", input.id.clone(), now));
        self.puts.extend(puts);
        Ok(Output::new(
            format!("Deleted section {name} with {} task(s)", tasks.len()),
            json!({ "deleted": { "sections": [input.id], "tasks": tasks } }),
        ))
    }

    // --- Labels ---

    fn unique_label(&self, id: &str, name: &str) -> Result<(), ToolError> {
        if self
            .data
            .labels
            .iter()
            .any(|label| label.id != id && label.name.eq_ignore_ascii_case(name))
        {
            return Err(ToolError::rule(
                format!("A label named {name} already exists."),
                "DUPLICATE",
            ));
        }
        Ok(())
    }

    pub(crate) fn add_label(&mut self, input: args::NewLabel) -> Result<Output, ToolError> {
        let now = self.now;
        let order = last(self.data.labels.iter().map(|label| label.order));
        let label = NewLabel {
            name: input.name,
            color: input.color,
            order,
        }
        .create((self.ids)(), now)?;
        self.unique_label(&label.id, &label.name)?;
        self.puts.push(put("labels", &label.id, &label, now)?);
        Ok(Output::new(
            format!("Added label @{} [id: {}]", label.name, label.id),
            json!({ "label": label }),
        ))
    }

    pub(crate) fn update_label(&mut self, input: args::EditLabel) -> Result<Output, ToolError> {
        let now = self.now;
        let mut label = self
            .data
            .labels
            .iter()
            .find(|label| label.id == input.id)
            .ok_or_else(|| ToolError::not_found("Label", &input.id))?
            .clone();
        if let Some(name) = &input.name {
            label.rename(name, now)?;
            self.unique_label(&label.id, &label.name)?;
        }
        if let Some(color) = &input.color {
            label.recolor(color, now)?;
        }
        self.puts.push(put("labels", &label.id, &label, now)?);
        Ok(Output::new(
            format!("Updated label @{} [id: {}]", label.name, label.id),
            json!({ "label": label }),
        ))
    }

    /// Deletes a label and takes it off every task.
    pub(crate) fn delete_label(&mut self, input: args::Id) -> Result<Output, ToolError> {
        let now = self.now;
        let label = self
            .data
            .labels
            .iter()
            .find(|label| label.id == input.id)
            .ok_or_else(|| ToolError::not_found("Label", &input.id))?
            .clone();
        let mut changed = Vec::new();
        for task in self
            .data
            .tasks
            .iter()
            .filter(|task| task.labels.contains(&input.id))
        {
            let mut task = task.clone();
            let labels = task
                .labels
                .iter()
                .filter(|id| **id != input.id)
                .cloned()
                .collect();
            task.apply(
                taskies_domain::TaskPatch {
                    labels: Some(labels),
                    ..taskies_domain::TaskPatch::default()
                },
                now,
            )?;
            changed.push(task);
        }
        let mut puts = put_tasks(&changed, now)?;
        puts.push(gone("labels", input.id.clone(), now));
        self.puts.extend(puts);
        Ok(Output::new(
            format!(
                "Deleted label @{} and took it off {} task(s)",
                label.name,
                changed.len()
            ),
            json!({ "deleted": input.id, "changed": changed.iter().map(|task| &task.id).collect::<Vec<_>>() }),
        ))
    }

    // --- Saved filters ---

    pub(crate) fn filters(&self) -> Output {
        let mut text = format!("Saved filters: {}", self.data.filters.len());
        for filter in &self.data.filters {
            text.push_str(&format!(
                "\n- {}: {} [id: {}]",
                filter.name, filter.query, filter.id
            ));
        }
        Output::new(text, json!({ "filters": self.data.filters }))
    }

    pub(crate) fn add_filter(&mut self, input: args::NewFilter) -> Result<Output, ToolError> {
        let now = self.now;
        let order = last(self.data.filters.iter().map(|filter| filter.order));
        let filter = FilterInput {
            name: input.name,
            query: input.query,
            color: input.color,
            favorite: input.favorite,
            order: Some(order),
            options: None,
        }
        .create((self.ids)(), now)?;
        self.puts.push(put("filters", &filter.id, &filter, now)?);
        Ok(Output::new(
            format!("Saved filter {} [id: {}]", filter.name, filter.id),
            json!({ "filter": filter }),
        ))
    }

    pub(crate) fn update_filter(&mut self, input: args::EditFilter) -> Result<Output, ToolError> {
        let now = self.now;
        let mut filter = self
            .data
            .filters
            .iter()
            .find(|filter| filter.id == input.id)
            .ok_or_else(|| ToolError::not_found("Filter", &input.id))?
            .clone();
        let changes = FilterInput {
            name: input.name.unwrap_or_else(|| filter.name.clone()),
            query: input.query.unwrap_or_else(|| filter.query.clone()),
            color: Some(input.color.unwrap_or_else(|| filter.color.clone())),
            favorite: Some(input.favorite.unwrap_or(filter.favorite)),
            order: Some(filter.order),
            options: Some(filter.options.clone()),
        };
        filter.apply(changes, now)?;
        self.puts.push(put("filters", &filter.id, &filter, now)?);
        Ok(Output::new(
            format!("Updated filter {} [id: {}]", filter.name, filter.id),
            json!({ "filter": filter }),
        ))
    }

    /// Deletes a saved filter with its view options.
    pub(crate) fn delete_filter(&mut self, input: args::Id) -> Result<Output, ToolError> {
        let now = self.now;
        let filter = self
            .data
            .filters
            .iter()
            .find(|filter| filter.id == input.id)
            .ok_or_else(|| ToolError::not_found("Filter", &input.id))?;
        let name = filter.name.clone();
        self.puts.push(gone("filters", input.id.clone(), now));
        self.puts
            .push(gone("views", format!("filter:{}", input.id), now));
        Ok(Output::new(
            format!("Deleted filter {name}"),
            json!({ "deleted": input.id }),
        ))
    }

    // --- Time entries ---

    pub(crate) fn entries(&self, input: args::OfTask) -> Result<Output, ToolError> {
        if let Some(task) = &input.task_id {
            self.data.task(task)?;
        }
        let entries: Vec<&taskies_domain::TimeEntry> = self
            .data
            .entries
            .iter()
            .filter(|entry| {
                input
                    .task_id
                    .as_ref()
                    .is_none_or(|task| entry.task_id == *task)
            })
            .collect();
        let total: i64 = entries.iter().map(|entry| entry.duration(self.now)).sum();
        let mut text = format!(
            "Time entries: {}, {} minute(s) in all",
            entries.len(),
            total / 60_000
        );
        for entry in &entries {
            let title = self
                .data
                .tasks
                .iter()
                .find(|task| task.id == entry.task_id)
                .map_or("(deleted task)", |task| task.title.as_str());
            text.push_str(&format!(
                "\n- {title}: {} minute(s){}{} [id: {}]",
                entry.duration(self.now) / 60_000,
                if entry.is_running() { ", running" } else { "" },
                if entry.note.is_empty() {
                    String::new()
                } else {
                    format!(", {}", entry.note)
                },
                entry.id
            ));
        }
        Ok(Output::new(
            text,
            json!({ "entries": entries, "totalMs": total }),
        ))
    }

    pub(crate) fn add_entry(&mut self, input: args::NewEntry) -> Result<Output, ToolError> {
        let now = self.now;
        self.data.task(&input.task_id)?;
        let offset = input.utc_offset_minutes;
        let started_at = self.instant("start", &input.start, offset)?;
        let ended_at = match &input.end {
            Some(end) => Some(self.instant("end", end, offset)?),
            None => None,
        };
        let entry = time::NewEntry {
            task_id: input.task_id,
            started_at,
            ended_at,
            minutes: input.minutes,
            note: input.note.unwrap_or_default(),
        }
        .create((self.ids)(), now)?;
        self.puts.push(put("timeEntries", &entry.id, &entry, now)?);
        Ok(Output::new(
            format!(
                "Added {} minute(s) [id: {}]",
                entry.duration(now) / 60_000,
                entry.id
            ),
            json!({ "entry": entry }),
        ))
    }

    /// Starts a timer on a task; unless parallel timers are on, other running timers stop.
    pub(crate) fn start_timer(&mut self, input: args::TaskId) -> Result<Output, ToolError> {
        let now = self.now;
        let title = self.data.task(&input.task_id)?.title.clone();
        let id = (self.ids)();
        let changed = time::start(
            &self.data.entries,
            &input.task_id,
            id,
            now,
            self.data.parallel,
        )?;
        for entry in &changed {
            self.puts.push(put("timeEntries", &entry.id, entry, now)?);
        }
        Ok(Output::new(
            format!("Timer running on {title}"),
            json!({ "changed": changed }),
        ))
    }

    pub(crate) fn stop_timer(&mut self, input: args::Id) -> Result<Output, ToolError> {
        let now = self.now;
        let entry = self
            .data
            .entries
            .iter()
            .find(|entry| entry.id == input.id)
            .ok_or_else(|| ToolError::not_found("Time entry", &input.id))?;
        let stopped = time::stop(entry, now)?;
        self.puts
            .push(put("timeEntries", &stopped.id, &stopped, now)?);
        Ok(Output::new(
            format!(
                "Timer stopped at {} minute(s)",
                stopped.duration(now) / 60_000
            ),
            json!({ "entry": stopped }),
        ))
    }

    pub(crate) fn delete_entry(&mut self, input: args::Id) -> Result<Output, ToolError> {
        let now = self.now;
        if !self.data.entries.iter().any(|entry| entry.id == input.id) {
            return Err(ToolError::not_found("Time entry", &input.id));
        }
        self.puts.push(gone("timeEntries", input.id.clone(), now));
        Ok(Output::new(
            "Deleted the time entry",
            json!({ "deleted": input.id }),
        ))
    }

    /// `text` (`YYYY-MM-DDTHH:MM` in the user's time zone) as UTC milliseconds.
    fn instant(
        &self,
        field: &str,
        text: &str,
        offset: Option<i32>,
    ) -> Result<Timestamp, ToolError> {
        let moment = self.moment(offset)?;
        let due = args::due(field, text)?;
        let Some(clock) = due.time else {
            return Err(
                ToolError::validation(format!("{field} needs a time: YYYY-MM-DDTHH:MM."))
                    .with_field(field),
            );
        };
        let local = due.date.to_datetime(clock);
        let utc = jiff::tz::Offset::UTC
            .to_timestamp(local)
            .map_err(|error| ToolError::internal("mcp.clock.range", error))?
            .as_millisecond();
        Ok(utc - i64::from(moment.clock.offset_minutes) * 60_000)
    }

    // --- Attachments ---

    /// The attachments' names, types and sizes; their files stay on the devices and the server.
    pub(crate) fn attachments(&self, input: args::OfTask) -> Result<Output, ToolError> {
        if let Some(task) = &input.task_id {
            self.data.task(task)?;
        }
        let files: Vec<&taskies_domain::Attachment> = self
            .data
            .attachments
            .iter()
            .filter(|file| {
                input
                    .task_id
                    .as_ref()
                    .is_none_or(|task| file.task_id == *task)
            })
            .collect();
        let mut text = format!("Attachments: {}", files.len());
        for file in &files {
            text.push_str(&format!(
                "\n- {} ({}, {} bytes) on task {} [id: {}]",
                file.name, file.mime_type, file.size, file.task_id, file.id
            ));
        }
        Ok(Output::new(text, json!({ "attachments": files })))
    }

    // --- Bulk ---

    /// The same changes for each task of `ids`; any failure writes nothing.
    pub(crate) fn update_many(&mut self, input: args::Bulk) -> Result<Output, ToolError> {
        if input.ids.is_empty() || input.ids.len() > BULK_LIMIT {
            return Err(
                ToolError::validation(format!("ids must list 1 to {BULK_LIMIT} tasks."))
                    .with_field("ids"),
            );
        }
        let mut seen = std::collections::HashSet::new();
        if let Some(twice) = input.ids.iter().find(|id| !seen.insert(*id)) {
            return Err(
                ToolError::validation(format!("ids lists {twice} more than once."))
                    .with_field("ids"),
            );
        }
        let mut changes = input.changes;
        if let Value::Object(map) = &mut changes {
            map.remove("id");
        }
        let template: args::Update = args::parse(changes)?;
        let mut lines = Vec::new();
        for id in &input.ids {
            let output = self.update(args::Update {
                id: id.clone(),
                ..template.clone()
            })?;
            lines.push(output.text);
        }
        Ok(Output::new(
            format!("Updated {} task(s):\n{}", input.ids.len(), lines.join("\n")),
            json!({ "updated": input.ids }),
        ))
    }
}
