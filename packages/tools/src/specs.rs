//! Tool names, descriptions and input JSON schemas.

use serde_json::{Value, json};

/// A tool as `tools/list` shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct Tool {
    pub name: &'static str,
    pub description: &'static str,
    pub schema: Value,
    /// True when the tool never changes data.
    pub read_only: bool,
}

const DUE: &str = "A date `YYYY-MM-DD`, optionally with a time: `YYYY-MM-DDTHH:MM`.";
const OFFSET: &str = "The user's UTC offset in minutes (for example 60 for UTC+01:00), used to decide what today is. Defaults to 0 (UTC).";

fn object(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false,
    })
}

fn tool(name: &'static str, description: &'static str, schema: Value, read_only: bool) -> Tool {
    Tool {
        name,
        description,
        schema,
        read_only,
    }
}

/// Every tool, in the order `tools/list` returns them.
pub fn tools() -> Vec<Tool> {
    let offset = json!({ "type": "integer", "description": OFFSET });
    let id = json!({ "type": "string", "description": "The task id." });
    let labels = json!({
        "type": "array",
        "items": { "type": "string" },
        "description": "Label names (without @). Labels that do not exist are created."
    });
    vec![
        tool(
            "list_projects",
            "Lists the user's projects with their ids, parents and sections.",
            object(json!({}), &[]),
            true,
        ),
        tool(
            "list_labels",
            "Lists the user's labels with their ids.",
            object(json!({}), &[]),
            true,
        ),
        tool(
            "search_tasks",
            "Finds tasks. `query` uses the Taskies filter language (for example `today | overdue`, `p1 & #Work`, `next 7 days`, `completed`); `text` matches words in titles, notes and label names. Give both to narrow the result. A query that does not name `completed` leaves completed tasks out. With neither, every open task is listed.",
            object(
                json!({
                    "query": { "type": "string", "description": "A filter query." },
                    "text": { "type": "string", "description": "Words to search for." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Most tasks to return (default 50)." },
                    "utcOffsetMinutes": offset,
                }),
                &[],
            ),
            true,
        ),
        tool(
            "get_task",
            "Returns one task with its subtasks, project and label names.",
            object(json!({ "id": id }), &["id"]),
            true,
        ),
        tool(
            "add_task",
            "Adds a task. `text` understands quick-add syntax: `Pay rent every month on the 1st #Home @bills p1 tomorrow 9am`. Project, due date, priority and the rest start from the user's task defaults unless the text or the other fields say otherwise.",
            object(
                json!({
                    "text": { "type": "string", "description": "The task, with optional quick-add syntax." },
                    "notes": { "type": "string" },
                    "projectId": { "type": "string", "description": "Project id; overrides `#Project` in the text." },
                    "sectionId": { "type": "string" },
                    "parentId": { "type": "string", "description": "Makes the task a subtask of this task." },
                    "due": { "type": "string", "description": DUE },
                    "priority": { "type": "integer", "minimum": 1, "maximum": 4, "description": "1 is the highest, 4 is none." },
                    "labels": labels,
                    "utcOffsetMinutes": offset,
                }),
                &["text"],
            ),
            false,
        ),
        tool(
            "update_task",
            "Changes fields of a task. Absent fields stay as they are; `null` clears `due`, `start`, `estimateMinutes` and `recurrence`. Moving a task (`projectId`, `sectionId`, `parentId`) moves its subtasks too.",
            object(
                json!({
                    "id": id,
                    "title": { "type": "string" },
                    "notes": { "type": "string" },
                    "due": { "type": ["string", "null"], "description": DUE },
                    "start": { "type": ["string", "null"], "description": DUE },
                    "priority": { "type": "integer", "minimum": 1, "maximum": 4 },
                    "labels": labels,
                    "estimateMinutes": { "type": ["integer", "null"], "minimum": 0 },
                    "recurrence": {
                        "type": ["object", "null"],
                        "description": "How the task repeats, as an RFC 5545 rule such as `FREQ=WEEKLY;BYDAY=MO`. `fromCompletion` counts the next date from the day it was completed.",
                        "properties": {
                            "rule": { "type": "string" },
                            "fromCompletion": { "type": "boolean" }
                        },
                        "required": ["rule"],
                        "additionalProperties": false
                    },
                    "projectId": { "type": "string" },
                    "sectionId": { "type": ["string", "null"] },
                    "parentId": { "type": ["string", "null"] },
                    "utcOffsetMinutes": offset,
                }),
                &["id"],
            ),
            false,
        ),
        tool(
            "complete_task",
            "Completes a task. A task with open subtasks cannot be completed: the error names them, so complete those first (open recurring subtasks do not block). A recurring task is not completed: it moves to its next date and stays open (set `forever` to stop the repeats and complete it).",
            object(
                json!({
                    "id": id,
                    "forever": { "type": "boolean", "description": "Complete a recurring task for good." },
                    "utcOffsetMinutes": offset,
                }),
                &["id"],
            ),
            false,
        ),
        tool(
            "reopen_task",
            "Reopens a completed task (and its completed parents, so it shows again).",
            object(json!({ "id": id }), &["id"]),
            false,
        ),
        tool(
            "delete_task",
            "Deletes a task and all its subtasks for good.",
            object(json!({ "id": id }), &["id"]),
            false,
        ),
        tool(
            "get_today",
            "Open tasks due today or earlier (overdue ones included).",
            object(json!({ "utcOffsetMinutes": offset }), &[]),
            true,
        ),
        tool(
            "get_upcoming",
            "Open tasks due from today through the next `days` days (default 7).",
            object(
                json!({
                    "days": { "type": "integer", "minimum": 1, "maximum": 365 },
                    "utcOffsetMinutes": offset,
                }),
                &[],
            ),
            true,
        ),
        tool(
            "get_overdue",
            "Open tasks due before today.",
            object(json!({ "utcOffsetMinutes": offset }), &[]),
            true,
        ),
    ]
}
