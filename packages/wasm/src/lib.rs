//! WebAssembly bindings to `taskies-domain`.
//!
//! Each function takes and returns plain JavaScript objects shaped like the domain types (see
//! `ts/generated/`). The typed wrapper in `ts/index.ts` is what the web app imports. Callers pass
//! the clock and new ids, so the domain stays deterministic.

use serde::Serialize;
use serde::de::DeserializeOwned;
use taskies_domain::{
    DomainError, Label, NewLabel, NewProject, NewSection, NewTask, Placement, Project,
    ProjectPatch, Section, Task, TaskPatch, tree, views,
};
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

#[wasm_bindgen(js_name = updateProject)]
pub fn update_project(project: JsValue, patch: JsValue, now: f64) -> Result<JsValue, JsError> {
    let mut project: Project = read(project)?;
    let patch: ProjectPatch = read(patch)?;
    project.apply(patch, millis(now)).map_err(reject)?;
    write(&project)
}

/// Checks that moving project `id` under `parent_id` creates no cycle.
#[wasm_bindgen(js_name = checkProjectParent)]
pub fn check_project_parent(projects: JsValue, id: &str, parent_id: &str) -> Result<(), JsError> {
    let projects: Vec<Project> = read(projects)?;
    tree::check_project(&projects, id, parent_id).map_err(reject)
}

#[wasm_bindgen(js_name = subprojects)]
pub fn subprojects(projects: JsValue, id: &str) -> Result<JsValue, JsError> {
    let projects: Vec<Project> = read(projects)?;
    write(&tree::subprojects(&projects, id))
}

#[wasm_bindgen(js_name = createLabel)]
pub fn create_label(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewLabel = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = renameLabel)]
pub fn rename_label(label: JsValue, name: &str, now: f64) -> Result<JsValue, JsError> {
    let mut label: Label = read(label)?;
    label.rename(name, millis(now)).map_err(reject)?;
    write(&label)
}

#[wasm_bindgen(js_name = recolorLabel)]
pub fn recolor_label(label: JsValue, color: &str, now: f64) -> Result<JsValue, JsError> {
    let mut label: Label = read(label)?;
    label.recolor(color, millis(now)).map_err(reject)?;
    write(&label)
}

#[wasm_bindgen(js_name = createSection)]
pub fn create_section(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewSection = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = renameSection)]
pub fn rename_section(section: JsValue, name: &str, now: f64) -> Result<JsValue, JsError> {
    let mut section: Section = read(section)?;
    section.rename(name, millis(now)).map_err(reject)?;
    write(&section)
}

/// Moves a task and its subtasks; returns every changed task.
#[wasm_bindgen(js_name = placeTask)]
pub fn place_task(tasks: JsValue, id: &str, target: JsValue, now: f64) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let target: Placement = read(target)?;
    write(&tree::place(&tasks, id, target, millis(now)).map_err(reject)?)
}

/// Completes a task and its open subtasks; returns every changed task.
#[wasm_bindgen(js_name = completeTree)]
pub fn complete_tree(tasks: JsValue, id: &str, now: f64) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    write(&tree::complete(&tasks, id, millis(now)).map_err(reject)?)
}

/// Reopens a task and its completed parents; returns every changed task.
#[wasm_bindgen(js_name = reopenTree)]
pub fn reopen_tree(tasks: JsValue, id: &str, now: f64) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    write(&tree::reopen(&tasks, id, millis(now)).map_err(reject)?)
}

/// Ids of a task and all its subtasks.
#[wasm_bindgen(js_name = subtree)]
pub fn subtree(tasks: JsValue, id: &str) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    write(&tree::subtree(&tasks, id))
}

#[wasm_bindgen(js_name = orderBetween)]
pub fn order_between(before: Option<f64>, after: Option<f64>) -> f64 {
    tree::order_between(before, after)
}
