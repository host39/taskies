//! Test data for the filter tests.

use jiff::civil::{Date, Time, date, time};

use crate::filter::context::{Clock, Context};
use crate::model::{Due, Label, NO_PRIORITY, Project, ReminderMode, Section, Task};

pub(crate) fn clock(today: Date) -> Clock {
    Clock {
        today,
        now: time(12, 0, 0, 0),
        offset_minutes: 0,
    }
}

/// Friday 2026-12-04 at noon, UTC.
pub(crate) fn friday() -> Clock {
    clock(date(2026, 12, 4))
}

pub(crate) fn project(id: &str, name: &str, parent: Option<&str>, order: f64) -> Project {
    Project {
        source_id: None,
        links: Vec::new(),
        id: id.to_owned(),
        name: name.to_owned(),
        parent_id: parent.map(str::to_owned),
        color: String::new(),
        inbox: false,
        defaults: None,
        account: None,
        order,
        created_at: 0,
        updated_at: 0,
    }
}

pub(crate) fn section(id: &str, project_id: &str, name: &str, order: f64) -> Section {
    Section {
        source_id: None,
        id: id.to_owned(),
        project_id: project_id.to_owned(),
        name: name.to_owned(),
        order,
        created_at: 0,
        updated_at: 0,
    }
}

pub(crate) fn label(id: &str, name: &str, order: f64) -> Label {
    Label {
        id: id.to_owned(),
        name: name.to_owned(),
        color: String::new(),
        order,
        created_at: 0,
        updated_at: 0,
        links: Vec::new(),
    }
}

pub(crate) fn task(id: &str, project_id: &str) -> Task {
    Task {
        source_id: None,
        links: Vec::new(),
        id: id.to_owned(),
        project_id: project_id.to_owned(),
        section_id: None,
        parent_id: None,
        title: id.to_owned(),
        notes: String::new(),
        due: None,
        start: None,
        recurrence: None,
        priority: NO_PRIORITY,
        labels: Vec::new(),
        reminders: Vec::new(),
        reminder_mode: ReminderMode::Once,
        estimate_minutes: None,
        completed_at: None,
        order: 0.0,
        created_at: 0,
        updated_at: 0,
    }
}

pub(crate) fn due(mut task: Task, date: Date) -> Task {
    task.due = Some(Due::day(date));
    task
}

pub(crate) fn due_at(mut task: Task, date: Date, at: Time) -> Task {
    task.due = Some(Due::at(date, at));
    task
}

/// Projects, sections, labels and tasks for the tests.
pub(crate) struct Data {
    pub projects: Vec<Project>,
    pub sections: Vec<Section>,
    pub labels: Vec<Label>,
    pub tasks: Vec<Task>,
}

impl Data {
    pub(crate) fn new(tasks: Vec<Task>) -> Self {
        let mut inbox = project("inbox", "Inbox", None, 0.0);
        inbox.inbox = true;
        Self {
            projects: vec![
                inbox,
                project("work", "Work", None, 1.0),
                project("client", "Client A", Some("work"), 0.0),
                project("deep", "Deep", Some("client"), 0.0),
                project("stuff", "Work stuff", None, 2.0),
                project("home", "Home", None, 3.0),
            ],
            sections: vec![
                section("s-next", "work", "Next", 0.0),
                section("s-later", "work", "Later", 1.0),
                section("s-home", "home", "Next", 0.0),
            ],
            labels: vec![
                label("l-home", "home", 0.0),
                label("l-errand", "errand", 1.0),
                label("l-cafe", "Café", 2.0),
            ],
            tasks,
        }
    }

    pub(crate) fn context(&self, clock: Clock) -> Context<'_> {
        Context::new(
            clock,
            &self.projects,
            &self.sections,
            &self.labels,
            &self.tasks,
        )
    }
}
