//! WebAssembly bindings to `taskies-domain`.
//!
//! Each function takes and returns plain JavaScript objects shaped like the domain types (see
//! `ts/generated/`). The typed wrapper in `ts/index.ts` is what the web app imports. Callers pass
//! the clock and new ids, so the domain stays deterministic.

use serde::Serialize;
use serde::de::DeserializeOwned;
use taskies_domain::{DomainError, NewProject, NewTask, Project, Task, TaskPatch, views};
use wasm_bindgen::prelude::{JsError, JsValue, wasm_bindgen};

fn read<T: DeserializeOwned>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(|error| JsError::new(&error.to_string()))
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value
        .serialize(&serializer)
        .map_err(|error| JsError::new(&error.to_string()))
}

fn reject(error: DomainError) -> JsError {
    JsError::new(&error.to_string())
}

/// Clock values arrive as JavaScript numbers (milliseconds since the epoch).
fn millis(now: f64) -> i64 {
    // Truncation is intended: timestamps are whole milliseconds well inside i64.
    #[allow(clippy::cast_possible_truncation)]
    let value = now as i64;
    value
}

#[wasm_bindgen(js_name = createTask)]
pub fn create_task(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewTask = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = updateTask)]
pub fn update_task(task: JsValue, patch: JsValue, now: f64) -> Result<JsValue, JsError> {
    let mut task: Task = read(task)?;
    let patch: TaskPatch = read(patch)?;
    task.apply(patch, millis(now)).map_err(reject)?;
    write(&task)
}

#[wasm_bindgen(js_name = completeTask)]
pub fn complete_task(task: JsValue, now: f64) -> Result<JsValue, JsError> {
    let mut task: Task = read(task)?;
    task.complete(millis(now));
    write(&task)
}

#[wasm_bindgen(js_name = reopenTask)]
pub fn reopen_task(task: JsValue, now: f64) -> Result<JsValue, JsError> {
    let mut task: Task = read(task)?;
    task.reopen(millis(now));
    write(&task)
}

#[wasm_bindgen(js_name = createProject)]
pub fn create_project(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewProject = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = createInbox)]
pub fn create_inbox(id: String, now: f64) -> Result<JsValue, JsError> {
    write(&Project::inbox(id, millis(now)))
}

#[wasm_bindgen(js_name = renameProject)]
pub fn rename_project(project: JsValue, name: String, now: f64) -> Result<JsValue, JsError> {
    let mut project: Project = read(project)?;
    project.rename(&name, millis(now)).map_err(reject)?;
    write(&project)
}

/// Which built-in date view to select.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
enum View {
    Today,
    Upcoming { days: i32 },
    Overdue,
}

fn parse_date(value: &str) -> Result<jiff::civil::Date, JsError> {
    value
        .parse()
        .map_err(|_| JsError::new(&format!("date: {value} is not a YYYY-MM-DD date")))
}

/// Returns the ids of the tasks in a built-in date view, in input order. `today` is the user's
/// local date (`YYYY-MM-DD`).
#[wasm_bindgen(js_name = selectView)]
pub fn select_view(tasks: JsValue, view: JsValue, today: &str) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let view: View = read(view)?;
    let today = parse_date(today)?;
    let ids: Vec<&str> = tasks
        .iter()
        .filter(|task| match view {
            View::Today => views::today(task, today),
            View::Upcoming { days } => views::upcoming(task, today, days),
            View::Overdue => views::overdue(task, today),
        })
        .map(|task| task.id.as_str())
        .collect();
    write(&ids)
}
