//! How tasks look in tool results: structured JSON plus one readable line each.

use serde_json::{Value, json};
use taskies_domain::{Due, Task};

use crate::data::Data;

fn due_text(due: Due) -> String {
    match due.time {
        Some(time) => format!("{} {}", due.date, time.strftime("%H:%M")),
        None => due.date.to_string(),
    }
}

/// The stored task plus the names its ids stand for.
pub(crate) fn task(task: &Task, data: &Data) -> Value {
    let mut value = serde_json::to_value(task).unwrap_or(Value::Null);
    if let Value::Object(map) = &mut value {
        map.insert(
            "projectName".to_owned(),
            json!(data.project(&task.project_id).map(|project| &project.name)),
        );
        let names: Vec<&str> = task
            .labels
            .iter()
            .filter_map(|id| data.labels.iter().find(|label| label.id == *id))
            .map(|label| label.name.as_str())
            .collect();
        map.insert("labelNames".to_owned(), json!(names));
        map.insert("completed".to_owned(), json!(task.is_completed()));
    }
    value
}

pub(crate) fn line(task: &Task, data: &Data) -> String {
    let mut notes = Vec::new();
    if let Some(due) = task.due {
        notes.push(format!("due {}", due_text(due)));
    }
    if task.priority < 4 {
        notes.push(format!("p{}", task.priority));
    }
    if let Some(project) = data.project(&task.project_id) {
        notes.push(format!("#{}", project.name));
    }
    for id in &task.labels {
        if let Some(label) = data.labels.iter().find(|label| label.id == *id) {
            notes.push(format!("@{}", label.name));
        }
    }
    if let Some(recurrence) = &task.recurrence {
        notes.push(format!("repeats {}", recurrence.rule));
    }
    if task.is_completed() {
        notes.push("completed".to_owned());
    }
    let notes = if notes.is_empty() {
        String::new()
    } else {
        format!(" ({})", notes.join(", "))
    };
    format!("- {}{notes} [id: {}]", task.title, task.id)
}

/// A list of tasks as text and `{ "tasks": [...] }`.
pub(crate) fn list(heading: &str, tasks: &[&Task], data: &Data) -> (String, Value) {
    let mut text = format!("{heading}: {}", tasks.len());
    for found in tasks {
        text.push('\n');
        text.push_str(&line(found, data));
    }
    let items: Vec<Value> = tasks.iter().map(|found| task(found, data)).collect();
    (text, json!({ "count": tasks.len(), "tasks": items }))
}
