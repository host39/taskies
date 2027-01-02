//! Tool names, descriptions and input JSON schemas.

use serde_json::{Value, json};
use taskies_domain::model::MAX_BEFORE;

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
    let name = json!({ "type": "string" });
    let color = json!({ "type": "string", "description": "A color name from the app's palette, such as `red` or `blue`." });
    let reminder_time = json!({
        "type": "string",
        "description": "Local date and time in YYYY-MM-DDTHH:MM:SS, without a time zone."
    });
    let reminders = json!({
        "type": "array",
        "description": "Replaces the task's complete reminder list. Omit to keep existing reminders.",
        "items": {
            "anyOf": [
                object(json!({ "kind": { "enum": ["atStart", "atDue", "overdue"] } }), &["kind"]),
                object(json!({
                    "kind": { "enum": ["beforeDue"] },
                    "minutes": { "type": "integer", "minimum": 1, "maximum": MAX_BEFORE }
                }), &["kind", "minutes"]),
                object(json!({
                    "kind": { "enum": ["atDateTime"] },
                    "at": reminder_time
                }), &["kind", "at"]),
                object(json!({
                    "kind": { "enum": ["interval"] },
                    "at": reminder_time,
                    "minutes": { "type": "integer", "minimum": 1, "maximum": u32::MAX }
                }), &["kind", "at", "minutes"])
            ]
        }
    });
    let mode = json!({ "enum": ["once", "fiveTimes", "nonstop"], "description": "How the reminders ring." });
    let only = |what: &str| json!({ "type": "string", "description": format!("Only the {what} of this task.") });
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
            "Adds a task. `text` understands quick-add syntax: `Pay rent every month on the 1st #Home @bills p1 tomorrow 9am`. Project, due date, priority and the rest start from the user's task defaults unless the text or the other fields say otherwise. On a server account, use list_projects to choose a synced project if the user has no synced default. If projectChoices is returned, the task was not added. Ask the user to choose one and retry with its projectId.",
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
            "Changes fields of a task. Absent fields stay as they are; `null` clears `due`, `start`, `estimateMinutes` and `recurrence`. Moving a task (`projectId`, `sectionId`, `parentId`) moves its subtasks too. To move it outside its parent’s project or section, pass `parentId: null` to detach it or specify a parent in the destination.",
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
                    "reminders": reminders,
                    "reminderMode": mode,
                    "utcOffsetMinutes": offset,
                }),
                &["id"],
            ),
            false,
        ),
        tool(
            "update_tasks",
            "Makes the same changes to several tasks at once (at most 100): `ids` plus any field of `update_task` except `id`. Nothing changes when one task fails.",
            object(
                json!({
                    "ids": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 100 },
                    "title": { "type": "string" },
                    "notes": { "type": "string" },
                    "due": { "type": ["string", "null"], "description": DUE },
                    "start": { "type": ["string", "null"], "description": DUE },
                    "priority": { "type": "integer", "minimum": 1, "maximum": 4 },
                    "labels": labels,
                    "estimateMinutes": { "type": ["integer", "null"], "minimum": 0 },
                    "projectId": { "type": "string" },
                    "sectionId": { "type": ["string", "null"] },
                    "parentId": { "type": ["string", "null"] },
                    "reminders": reminders,
                    "reminderMode": mode,
                    "utcOffsetMinutes": offset,
                }),
                &["ids"],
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
            "Deletes a task and all its subtasks (and their time entries and attachments) for good. Confirm with the user first.",
            object(json!({ "id": id }), &["id"]),
            false,
        ),
        tool(
            "add_project",
            "Adds a project, last among its siblings. A sub-project needs `parentId`.",
            object(
                json!({ "name": name, "parentId": { "type": "string" }, "color": color }),
                &["name"],
            ),
            false,
        ),
        tool(
            "update_project",
            "Renames, recolors, moves (`parentId`, `null` for the top level) or reorders a project.",
            object(
                json!({
                    "id": { "type": "string" },
                    "name": name,
                    "parentId": { "type": ["string", "null"] },
                    "color": color,
                    "order": { "type": "number" },
                }),
                &["id"],
            ),
            false,
        ),
        tool(
            "delete_project",
            "Deletes a project for good with its sub-projects, sections and tasks (and their time entries and attachments). Only the owner can delete a shared project. The Inbox cannot be deleted. Confirm with the user first.",
            object(json!({ "id": { "type": "string" } }), &["id"]),
            false,
        ),
        tool(
            "add_section",
            "Adds a section at the end of a project.",
            object(
                json!({ "projectId": { "type": "string" }, "name": name }),
                &["projectId", "name"],
            ),
            false,
        ),
        tool(
            "update_section",
            "Renames or reorders a section.",
            object(
                json!({ "id": { "type": "string" }, "name": name, "order": { "type": "number" } }),
                &["id"],
            ),
            false,
        ),
        tool(
            "delete_section",
            "Deletes a section for good with its tasks. Confirm with the user first.",
            object(json!({ "id": { "type": "string" } }), &["id"]),
            false,
        ),
        tool(
            "add_label",
            "Adds a label. Names are unique, ignoring case.",
            object(json!({ "name": name, "color": color }), &["name"]),
            false,
        ),
        tool(
            "update_label",
            "Renames or recolors a label.",
            object(
                json!({ "id": { "type": "string" }, "name": name, "color": color }),
                &["id"],
            ),
            false,
        ),
        tool(
            "delete_label",
            "Deletes a label and takes it off every task. Confirm with the user first.",
            object(json!({ "id": { "type": "string" } }), &["id"]),
            false,
        ),
        tool(
            "list_filters",
            "Lists the user's saved filters with their queries. Run one with `search_tasks` and its query.",
            object(json!({}), &[]),
            true,
        ),
        tool(
            "add_filter",
            "Saves a filter: a name and a query in the Taskies filter language.",
            object(
                json!({ "name": name, "query": { "type": "string" }, "color": color, "favorite": { "type": "boolean" } }),
                &["name", "query"],
            ),
            false,
        ),
        tool(
            "update_filter",
            "Changes a saved filter's name, query, color or favorite flag.",
            object(
                json!({
                    "id": { "type": "string" },
                    "name": name,
                    "query": { "type": "string" },
                    "color": color,
                    "favorite": { "type": "boolean" },
                }),
                &["id"],
            ),
            false,
        ),
        tool(
            "delete_filter",
            "Deletes a saved filter. Its tasks stay. Confirm with the user first.",
            object(json!({ "id": { "type": "string" } }), &["id"]),
            false,
        ),
        tool(
            "list_time_entries",
            "Lists tracked time with the total, for every task or one.",
            object(json!({ "taskId": only("time entries") }), &[]),
            true,
        ),
        tool(
            "add_time_entry",
            "Logs time on a task: a `start` with `end` or `minutes`.",
            object(
                json!({
                    "taskId": { "type": "string" },
                    "start": { "type": "string", "description": "`YYYY-MM-DDTHH:MM` in the user's time zone." },
                    "end": { "type": "string", "description": "`YYYY-MM-DDTHH:MM` in the user's time zone." },
                    "minutes": { "type": "integer", "minimum": 1 },
                    "note": { "type": "string" },
                    "utcOffsetMinutes": offset,
                }),
                &["taskId", "start"],
            ),
            false,
        ),
        tool(
            "start_timer",
            "Starts a timer on a task. Other running timers stop unless the user allows parallel timers.",
            object(json!({ "taskId": { "type": "string" } }), &["taskId"]),
            false,
        ),
        tool(
            "stop_timer",
            "Stops a running timer, given its time entry id.",
            object(json!({ "id": { "type": "string" } }), &["id"]),
            false,
        ),
        tool(
            "delete_time_entry",
            "Deletes a time entry for good. Confirm with the user first.",
            object(json!({ "id": { "type": "string" } }), &["id"]),
            false,
        ),
        tool(
            "list_attachments",
            "Lists attached files (name, type, size), for every task or one. The files' contents are not available here.",
            object(json!({ "taskId": only("attachments") }), &[]),
            true,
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
