//! WebAssembly bindings to `taskies-domain`.
//!
//! Each function takes and returns plain JavaScript objects shaped like the domain types (see
//! `ts/generated/`). The typed wrapper in `ts/index.ts` is what the web app imports. Callers pass
//! the clock and new ids, so the domain stays deterministic.

use std::collections::HashSet;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use taskies_domain::attachment::{self, NewAttachment};
use taskies_domain::board::{self, Move, Scope};
use taskies_domain::calendar::{self, Options as CalendarOptions, Range};
use taskies_domain::defaults::{Catalog, Layers, TaskDefaults};
use taskies_domain::deletion::{self, DeletionData, DeletionKind};
use taskies_domain::filter::{Clock, Context, Filter, FilterError, GroupBy, Sort};
use taskies_domain::habits::{self, HabitSchedule};
use taskies_domain::list_import::{self, ListData};
use taskies_domain::quickadd::{self, Span};
use taskies_domain::reminders::{
    self, Options as ReminderOptions, Snooze, SnoozeChoice, SummarySchedule,
};
use taskies_domain::sync::{self, Kind, Member, Members, NewAccount, Revival};
use taskies_domain::time::{self, By, EntryPatch, NewEntry, Period};
use taskies_domain::{
    Columns, DomainError, Due, FilterInput, Label, NewLabel, NewProject, NewSection, NewTask,
    Placement, Project, ProjectPatch, Recurrence, Reminder, SavedFilter, Section, Task, TaskPatch,
    TimeEntry, filter, recurrence, tree, views,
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
    now as i64
}

#[wasm_bindgen(js_name = fieldLimits)]
pub fn field_limits() -> Result<JsValue, JsError> {
    use taskies_domain::{commands, defaults, model};

    write(&serde_json::json!({
        "title": commands::MAX_TITLE,
        "taskNotes": commands::MAX_NOTES,
        "timeEntryNote": time::MAX_NOTE,
        "beforeDueMinutes": model::MAX_BEFORE,
        "defaultDays": defaults::MAX_DAYS,
        "recurrenceNumber": recurrence::MAX_NUMBER,
    }))
}

#[wasm_bindgen(js_name = syncPushBodyLimit)]
pub fn sync_push_body_limit() -> usize {
    sync::PUSH_BODY_LIMIT
}

#[wasm_bindgen(js_name = syncRecordDataLimit)]
pub fn sync_record_data_limit() -> usize {
    sync::RECORD_DATA_LIMIT
}

#[wasm_bindgen(js_name = deviceSettingsFields)]
pub fn device_settings_fields() -> Result<JsValue, JsError> {
    write(&sync::DEVICE_SETTINGS)
}

#[wasm_bindgen(js_name = planHabit)]
pub fn plan_habit(schedules: JsValue, completed: JsValue, today: &str) -> Result<JsValue, JsError> {
    let schedules: Vec<HabitSchedule> = read(schedules)?;
    let completed: Vec<jiff::civil::Date> = read(completed)?;
    write(&habits::plan(&schedules, &completed, parse_date(today)?).map_err(reject)?)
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

#[wasm_bindgen(js_name = copyList)]
pub fn copy_list(
    source: JsValue,
    project_id: String,
    account: String,
    section_ids: JsValue,
    task_ids: JsValue,
) -> Result<JsValue, JsError> {
    let source: ListData = read(source)?;
    let sections = read(section_ids)?;
    let tasks = read(task_ids)?;
    write(&list_import::copy_list(source, project_id, account, sections, tasks).map_err(reject)?)
}

#[wasm_bindgen(js_name = mergeList)]
pub fn merge_list(
    source: JsValue,
    destination: JsValue,
    section_ids: JsValue,
    task_ids: JsValue,
) -> Result<JsValue, JsError> {
    let source: ListData = read(source)?;
    let destination: ListData = read(destination)?;
    let sections = read(section_ids)?;
    let tasks = read(task_ids)?;
    write(&list_import::merge_list(source, destination, sections, tasks).map_err(reject)?)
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

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DeletionRows {
    projects: Vec<Project>,
    sections: Vec<Section>,
    tasks: Vec<Task>,
    time_entries: Vec<TimeEntry>,
    attachments: Vec<taskies_domain::Attachment>,
    labels: Vec<Label>,
    filters: Vec<SavedFilter>,
}

#[wasm_bindgen(js_name = planDelete)]
pub fn plan_delete(rows: JsValue, kind: JsValue, id: &str, now: f64) -> Result<JsValue, JsError> {
    let rows: DeletionRows = read(rows)?;
    let kind: DeletionKind = read(kind)?;
    let data = DeletionData {
        projects: &rows.projects,
        sections: &rows.sections,
        tasks: &rows.tasks,
        entries: &rows.time_entries,
        attachments: &rows.attachments,
        labels: &rows.labels,
        filters: &rows.filters,
        ..DeletionData::default()
    };
    write(
        &deletion::plan(data, kind, id, millis(now))
            .map_err(|error| JsError::new(&error.to_string()))?,
    )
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

#[wasm_bindgen(js_name = placeTaskNear)]
pub fn place_task_near(
    tasks: JsValue,
    id: &str,
    neighbor: &str,
    after: bool,
    now: f64,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    write(&tree::place_near(&tasks, id, neighbor, after, millis(now)).map_err(reject)?)
}

fn parse_local(value: &str) -> Result<jiff::civil::DateTime, JsError> {
    value
        .parse()
        .map_err(|_| JsError::new(&format!("local: {value} is not a YYYY-MM-DDTHH:MM:SS time")))
}

/// Ids of the open subtasks, at every level, that keep a task from being completed (recurring
/// subtasks do not count).
#[wasm_bindgen]
pub fn blockers(tasks: JsValue, id: &str) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    write(&tree::blockers(&tasks, id))
}

/// Completes a task, or moves a recurring task to its next date; open subtasks that do not
/// repeat block it. `local`
/// is the user's wall clock (`YYYY-MM-DDTHH:MM:SS`). Returns `{ changed, rescheduled }`.
#[wasm_bindgen(js_name = completeTree)]
pub fn complete_tree(tasks: JsValue, id: &str, now: f64, local: &str) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let local = parse_local(local)?;
    write(&tree::complete(&tasks, id, millis(now), local).map_err(reject)?)
}

/// Completes a task with its open subtasks ("Complete all"), or moves a recurring task to its
/// next date with its subtasks open again. Returns `{ changed, rescheduled }`.
#[wasm_bindgen(js_name = completeAll)]
pub fn complete_all(tasks: JsValue, id: &str, now: f64, local: &str) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let local = parse_local(local)?;
    write(&tree::complete_all(&tasks, id, millis(now), local).map_err(reject)?)
}

/// Removes a task's recurrence and completes it; open subtasks that do not repeat block it.
#[wasm_bindgen(js_name = completeForever)]
pub fn complete_forever(
    tasks: JsValue,
    id: &str,
    now: f64,
    local: &str,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let local = parse_local(local)?;
    write(&tree::complete_forever(&tasks, id, millis(now), local).map_err(reject)?)
}

/// Sets (or with `null` removes) how a task repeats. A task without a due date becomes due
/// `today` (`YYYY-MM-DD`).
#[wasm_bindgen(js_name = setRecurrence)]
pub fn set_recurrence(
    task: JsValue,
    recurrence: JsValue,
    today: &str,
    now: f64,
) -> Result<JsValue, JsError> {
    let mut task: Task = read(task)?;
    let recurrence: Option<Recurrence> = read(recurrence)?;
    task.set_recurrence(recurrence, parse_date(today)?, millis(now))
        .map_err(reject)?;
    write(&task)
}

/// The next due date after a completion at `local`, or `null` when the series ends.
#[wasm_bindgen(js_name = nextOccurrence)]
pub fn next_occurrence(due: JsValue, recurrence: JsValue, local: &str) -> Result<JsValue, JsError> {
    let due: Due = read(due)?;
    let recurrence: Recurrence = read(recurrence)?;
    let local = parse_local(local)?;
    write(&recurrence::next(due, &recurrence, local).map_err(reject)?)
}

/// End of the current quiet window, or null when reminders may ring.
#[wasm_bindgen(js_name = quietUntil)]
pub fn quiet_until(local: &str, options: JsValue) -> Result<JsValue, JsError> {
    let options: ReminderOptions = read(options)?;
    write(&options.quiet_until(parse_local(local)?))
}

/// Local quiet windows for projection onto the device clock.
#[wasm_bindgen(js_name = quietWindows)]
pub fn quiet_windows(after: &str, until: &str, options: JsValue) -> Result<JsValue, JsError> {
    let options: ReminderOptions = read(options)?;
    write(&options.quiet_windows(parse_local(after)?, parse_local(until)?))
}

/// The open task IDs in a summary planned for one nominal local day.
#[wasm_bindgen(js_name = planDailySummary)]
pub fn plan_daily_summary(
    tasks: JsValue,
    schedule: JsValue,
    day: &str,
    options: JsValue,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let schedule: SummarySchedule = read(schedule)?;
    let options: ReminderOptions = read(options)?;
    write(&schedule.plan(&tasks, parse_date(day)?, &options))
}

/// The alarms that ring in `(after, until]` (local `YYYY-MM-DDTHH:MM:SS`), one per task.
#[wasm_bindgen(js_name = dueAlarms)]
pub fn due_alarms(
    tasks: JsValue,
    snoozes: JsValue,
    after: &str,
    until: &str,
    options: JsValue,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let snoozes: Vec<Snooze> = read(snoozes)?;
    let options: ReminderOptions = read(options)?;
    let alarms = reminders::due(
        &tasks,
        &snoozes,
        parse_local(after)?,
        parse_local(until)?,
        &options,
    );
    write(&alarms)
}

/// The next local time any task rings after `after`, within `horizon` days, or `null`.
#[wasm_bindgen(js_name = nextAlarm)]
pub fn next_alarm(
    tasks: JsValue,
    snoozes: JsValue,
    after: &str,
    horizon: u32,
    options: JsValue,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let snoozes: Vec<Snooze> = read(snoozes)?;
    let options: ReminderOptions = read(options)?;
    let next = reminders::next(
        &tasks,
        &snoozes,
        parse_local(after)?,
        i64::from(horizon),
        &options,
    );
    write(&next.map(|at| at.to_string()))
}

/// Every alarm in `(after, until]`, in time order, at most `limit`: what a phone schedules ahead.
#[wasm_bindgen(js_name = upcomingAlarms)]
pub fn upcoming_alarms(
    tasks: JsValue,
    snoozes: JsValue,
    after: &str,
    until: &str,
    options: JsValue,
    limit: u32,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let snoozes: Vec<Snooze> = read(snoozes)?;
    let options: ReminderOptions = read(options)?;
    let alarms = reminders::upcoming(
        &tasks,
        &snoozes,
        parse_local(after)?,
        parse_local(until)?,
        &options,
        limit as usize,
    );
    write(&alarms)
}

/// A snooze of `minutes` from the local time `now`.
/// Calculate the civil or elapsed snooze target before applying the device time zone.
#[wasm_bindgen(js_name = planSnooze)]
pub fn plan_snooze(choice: JsValue, now: &str, time: &str) -> Result<JsValue, JsError> {
    let choice: SnoozeChoice = read(choice)?;
    let reminder_time = time
        .parse()
        .map_err(|error: jiff::Error| JsError::new(&error.to_string()))?;
    write(&reminders::snooze_target(
        choice,
        parse_local(now)?,
        reminder_time,
    ))
}

#[wasm_bindgen(js_name = snoozeTask)]
pub fn snooze_task(task_id: &str, now: &str, minutes: u32) -> Result<JsValue, JsError> {
    let snooze = reminders::snooze(task_id, parse_local(now)?, minutes)
        .ok_or_else(|| JsError::new("minutes: the snooze ends past the supported range"))?;
    write(&snooze)
}

/// When each of `reminders` first rings (local `YYYY-MM-DDTHH:MM:SS`), `null` for one whose date
/// is missing, for the task editor.
#[wasm_bindgen(js_name = firstRings)]
pub fn first_rings(
    reminders: JsValue,
    start: JsValue,
    due: JsValue,
    options: JsValue,
) -> Result<JsValue, JsError> {
    let reminders: Vec<Reminder> = read(reminders)?;
    let start: Option<Due> = read(start)?;
    let due: Option<Due> = read(due)?;
    let options: ReminderOptions = read(options)?;
    let rings: Vec<Option<String>> = reminders
        .iter()
        .map(|reminder| {
            reminders::first(reminder, start.as_ref(), due.as_ref(), &options)
                .map(|at| at.to_string())
        })
        .collect();
    write(&rings)
}

#[wasm_bindgen(js_name = describeRecurrence)]
pub fn describe_recurrence(recurrence: JsValue, due: JsValue) -> Result<String, JsError> {
    let recurrence: Recurrence = read(recurrence)?;
    let due: Option<Due> = read(due)?;
    Ok(recurrence::describe(&recurrence, due))
}

#[wasm_bindgen(js_name = recurrencePresets)]
pub fn recurrence_presets(due: JsValue) -> Result<JsValue, JsError> {
    let due: Due = read(due)?;
    write(&recurrence::presets(due))
}

/// Dates (`YYYY-MM-DD`) from `from` through `to` on which the task falls due.
#[wasm_bindgen(js_name = occurrences)]
pub fn occurrences(task: JsValue, from: &str, to: &str) -> Result<JsValue, JsError> {
    let task: Task = read(task)?;
    let dates: Vec<String> = recurrence::occurrences(&task, parse_date(from)?, parse_date(to)?)
        .iter()
        .map(ToString::to_string)
        .collect();
    write(&dates)
}

/// Which calendar view a range is for.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum CalendarView {
    Week,
    Month,
    Year,
}

/// The days a calendar view around `date` covers. `week_start` is the first day of the week,
/// 1 (Monday) to 7 (Sunday).
#[wasm_bindgen(js_name = calendarRange)]
pub fn calendar_range(view: JsValue, date: &str, week_start: u8) -> Result<JsValue, JsError> {
    let view: CalendarView = read(view)?;
    let date = parse_date(date)?;
    let start = i8::try_from(week_start)
        .ok()
        .and_then(|day| jiff::civil::Weekday::from_monday_one_offset(day).ok())
        .ok_or_else(|| JsError::new("weekStart: must be 1 (Monday) to 7 (Sunday)"))?;
    let range: Range = match view {
        CalendarView::Week => calendar::week(date, start),
        CalendarView::Month => calendar::month(date, start),
        CalendarView::Year => calendar::year(date),
    };
    write(&range)
}

/// Each day from `from` through `to` with the tasks it shows. `today` is the local date.
#[wasm_bindgen(js_name = calendarDays)]
pub fn calendar_days(
    tasks: JsValue,
    from: &str,
    to: &str,
    today: &str,
    options: JsValue,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let options: CalendarOptions = read(options)?;
    let days = calendar::days(
        &tasks,
        parse_date(from)?,
        parse_date(to)?,
        parse_date(today)?,
        &options,
    )
    .map_err(reject)?;
    write(&days)
}

/// How many tasks each day from `from` through `to` shows, for the year view.
#[wasm_bindgen(js_name = calendarCounts)]
pub fn calendar_counts(
    tasks: JsValue,
    from: &str,
    to: &str,
    today: &str,
    options: JsValue,
) -> Result<Vec<u32>, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let options: CalendarOptions = read(options)?;
    calendar::counts(
        &tasks,
        parse_date(from)?,
        parse_date(to)?,
        parse_date(today)?,
        &options,
    )
    .map_err(reject)
}

/// Moves a task dropped on `date` in the calendar: the due date moves there with its time, the
/// start date by the same number of days.
#[wasm_bindgen(js_name = rescheduleTask)]
pub fn reschedule_task(task: JsValue, date: &str, now: f64) -> Result<JsValue, JsError> {
    let mut task: Task = read(task)?;
    calendar::reschedule(&mut task, parse_date(date)?, millis(now)).map_err(reject)?;
    write(&task)
}

/// Reads an RRULE from CalDAV (with or without `RRULE:`).
#[wasm_bindgen(js_name = parseRrule)]
pub fn parse_rrule(text: &str) -> Result<JsValue, JsError> {
    write(&recurrence::parse_rrule(text).map_err(reject)?)
}

/// The RRULE value to write to CalDAV.
#[wasm_bindgen(js_name = toRrule)]
pub fn to_rrule(recurrence: JsValue) -> Result<String, JsError> {
    let recurrence: Recurrence = read(recurrence)?;
    recurrence::to_rrule(&recurrence).map_err(reject)
}

/// Reopens a task and its completed parents; returns every changed task.
#[wasm_bindgen(js_name = reopenTree)]
pub fn reopen_tree(tasks: JsValue, id: &str, now: f64) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    write(&tree::reopen(&tasks, id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = orderBetween)]
pub fn order_between(before: Option<f64>, after: Option<f64>) -> f64 {
    tree::order_between(before, after)
}

/// What filters run over: everything the app has loaded.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilterData {
    #[serde(default)]
    projects: Vec<Project>,
    #[serde(default)]
    sections: Vec<Section>,
    #[serde(default)]
    labels: Vec<Label>,
    #[serde(default)]
    tasks: Vec<Task>,
    /// Time entries, for `spent over:`, `over estimate` and sorting by time spent.
    #[serde(default)]
    time_entries: Vec<TimeEntry>,
}

impl FilterData {
    fn context(&self, clock: Clock, instant: i64) -> Context<'_> {
        Context::new(
            clock,
            &self.projects,
            &self.sections,
            &self.labels,
            &self.tasks,
        )
        .with_time(&self.tasks, &self.time_entries, instant)
    }
}

/// The user's clock plus how to sort and group.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilterOptions {
    /// Local date, `YYYY-MM-DD`.
    today: String,
    /// Local time, `HH:MM:SS`.
    now: String,
    #[serde(default)]
    offset_minutes: i32,
    #[serde(default)]
    sort: Vec<Sort>,
    #[serde(default)]
    group: GroupBy,
    /// The current time in milliseconds, for running timers; 0 when absent.
    #[serde(default)]
    instant: f64,
}

impl FilterOptions {
    fn clock(&self) -> Result<Clock, JsError> {
        let now = self
            .now
            .parse()
            .map_err(|_| JsError::new(&format!("now: {} is not a HH:MM:SS time", self.now)))?;
        Ok(Clock {
            today: parse_date(&self.today)?,
            now,
            offset_minutes: self.offset_minutes,
        })
    }
}

/// Character offset to UTF-16 offset, the unit of JavaScript string indexes.
fn utf16(query: &str, offset: usize) -> usize {
    query.chars().take(offset).map(char::len_utf16).sum()
}

/// Parses a query into one filter per comma-separated part. A syntax error is thrown as a
/// plain `{ message, start, end }` object (UTF-16 offsets) that `ts/index.ts` wraps.
#[wasm_bindgen(js_name = parseFilter)]
pub fn parse_filter(query: &str) -> Result<JsValue, JsValue> {
    match filter::parse(query) {
        Ok(filters) => Ok(write(&filters)?),
        Err(error) => Err(write(&FilterError {
            start: utf16(query, error.start),
            end: utf16(query, error.end),
            message: error.message,
        })?),
    }
}

#[wasm_bindgen(js_name = printFilter)]
pub fn print_filter(filters: JsValue) -> Result<String, JsError> {
    let filters: Vec<Filter> = read(filters)?;
    Ok(filter::print(&filters))
}

/// Selects, sorts and groups: one list of groups per query.
#[wasm_bindgen(js_name = runFilter)]
pub fn run_filter(filters: JsValue, data: JsValue, options: JsValue) -> Result<JsValue, JsError> {
    let filters: Vec<Filter> = read(filters)?;
    let data: FilterData = read(data)?;
    let options: FilterOptions = read(options)?;
    let context = data.context(options.clock()?, millis(options.instant));
    write(&filter::run(
        &filters,
        &data.tasks,
        &context,
        &options.sort,
        options.group,
    ))
}

/// Project, section and label names in the filters that match nothing.
#[wasm_bindgen(js_name = checkFilter)]
pub fn check_filter(filters: JsValue, data: JsValue) -> Result<JsValue, JsError> {
    let filters: Vec<Filter> = read(filters)?;
    let data: FilterData = read(data)?;
    // Names do not depend on the clock; any date will do.
    let clock = Clock {
        today: jiff::civil::date(2000, 1, 1),
        now: jiff::civil::Time::midnight(),
        offset_minutes: 0,
    };
    write(&filter::check(&filters, &data.context(clock, 0)))
}

/// Ids of the open tasks whose title, notes or labels contain every word, in input order, or
/// sorted by `options.sort` when it is not empty.
#[wasm_bindgen(js_name = searchTasks)]
pub fn search_tasks(query: &str, data: JsValue, options: JsValue) -> Result<JsValue, JsError> {
    let data: FilterData = read(data)?;
    let options: FilterOptions = read(options)?;
    let context = data.context(options.clock()?, millis(options.instant));
    let ids = filter::search(query, &data.tasks, &context);
    if options.sort.is_empty() {
        return write(&ids);
    }
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let mut found: Vec<&Task> = data
        .tasks
        .iter()
        .filter(|task| wanted.contains(task.id.as_str()))
        .collect();
    filter::sort(&mut found, &options.sort, &context);
    let ids: Vec<&str> = found.iter().map(|task| task.id.as_str()).collect();
    write(&ids)
}

#[wasm_bindgen(js_name = createFilter)]
pub fn create_filter(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: FilterInput = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = updateFilter)]
pub fn update_filter(filter: JsValue, input: JsValue, now: f64) -> Result<JsValue, JsError> {
    let mut filter: SavedFilter = read(filter)?;
    let input: FilterInput = read(input)?;
    filter.apply(input, millis(now)).map_err(reject)?;
    write(&filter)
}

/// Projects, sections and labels, to check ids and match names against.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogData {
    #[serde(default)]
    projects: Vec<Project>,
    #[serde(default)]
    sections: Vec<Section>,
    #[serde(default)]
    labels: Vec<Label>,
}

impl CatalogData {
    fn catalog(&self) -> Catalog<'_> {
        Catalog {
            projects: &self.projects,
            sections: &self.sections,
            labels: &self.labels,
        }
    }
}

/// The app's own task defaults: what every unset field means.
#[wasm_bindgen(js_name = appDefaults)]
pub fn app_defaults() -> Result<JsValue, JsError> {
    write(&TaskDefaults::app())
}

/// Checks task defaults and returns them in canonical form.
#[wasm_bindgen(js_name = cleanDefaults)]
pub fn clean_defaults(defaults: JsValue) -> Result<JsValue, JsError> {
    let defaults: TaskDefaults = read(defaults)?;
    write(&defaults.clean().map_err(reject)?)
}

/// The fields a new task starts with: typed values, then quick-add syntax, then the view's
/// context, then the project's defaults, then the global ones. `today` is `YYYY-MM-DD`.
#[wasm_bindgen(js_name = resolveDefaults)]
pub fn resolve_defaults(
    layers: JsValue,
    catalog: JsValue,
    today: &str,
) -> Result<JsValue, JsError> {
    let layers: Layers = read(layers)?;
    let data: CatalogData = read(catalog)?;
    write(&taskies_domain::defaults::resolve(
        &layers,
        data.catalog(),
        parse_date(today)?,
    ))
}

/// What `parseQuickAdd` needs besides the text. Ranges are UTF-16 string indexes.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuickAddOptions {
    #[serde(flatten)]
    catalog: CatalogData,
    today: String,
    now: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    ignore: Vec<Span>,
    #[serde(default)]
    joined_projects: Vec<String>,
}

/// UTF-16 offset to character offset.
fn chars(text: &str, offset: usize) -> usize {
    let mut units = 0;
    for (index, c) in text.chars().enumerate() {
        if units >= offset {
            return index;
        }
        units += c.len_utf16();
    }
    text.chars().count()
}

/// Reads quick-add syntax. Token ranges in the result, and `ignore` ranges in the
/// options, are UTF-16 string indexes.
#[wasm_bindgen(js_name = parseQuickAdd)]
pub fn parse_quick_add(text: &str, options: JsValue) -> Result<JsValue, JsError> {
    let options: QuickAddOptions = read(options)?;
    let now = options
        .now
        .parse()
        .map_err(|_| JsError::new(&format!("now: {} is not a HH:MM:SS time", options.now)))?;
    let ignore: Vec<Span> = options
        .ignore
        .iter()
        .map(|span| Span {
            start: chars(text, span.start),
            end: chars(text, span.end),
        })
        .collect();
    let mut found = quickadd::parse(
        text,
        options.catalog.catalog(),
        &quickadd::Options {
            today: parse_date(&options.today)?,
            now,
            project_id: options.project_id.as_deref(),
            ignore: &ignore,
            joined_projects: &options.joined_projects,
        },
    );
    for token in &mut found.tokens {
        token.start = utf16(text, token.start);
        token.end = utf16(text, token.end);
    }
    write(&found)
}

/// What a board needs besides the tasks.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoardScope {
    /// Local date, `YYYY-MM-DD`.
    today: String,
    /// The first day of the week, 1 (Monday) to 7 (Sunday); Monday when absent.
    #[serde(default)]
    week_start: Option<i8>,
    #[serde(default)]
    sections: Vec<Section>,
    #[serde(default)]
    labels: Vec<Label>,
}

impl BoardScope {
    fn scope(&self) -> Result<Scope<'_>, JsError> {
        let week_start = jiff::civil::Weekday::from_monday_one_offset(self.week_start.unwrap_or(1))
            .map_err(|_| JsError::new("weekStart: must be 1 (Monday) to 7 (Sunday)"))?;
        Ok(Scope {
            today: parse_date(&self.today)?,
            week_start,
            sections: &self.sections,
            labels: &self.labels,
        })
    }
}

/// The columns of a board for tasks already selected and sorted for the view.
#[wasm_bindgen(js_name = boardColumns)]
pub fn board_columns(tasks: JsValue, by: JsValue, scope: JsValue) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let by: Columns = read(by)?;
    let scope: BoardScope = read(scope)?;
    let refs: Vec<&Task> = tasks.iter().collect();
    write(&board::columns(&refs, by, &scope.scope()?))
}

/// What dropping a card in a column does; returns every changed task.
#[wasm_bindgen(js_name = moveCard)]
pub fn move_card(
    tasks: JsValue,
    by: JsValue,
    step: JsValue,
    scope: JsValue,
    now: f64,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let by: Columns = read(by)?;
    let step: Move = read(step)?;
    let scope: BoardScope = read(scope)?;
    write(&board::place(&tasks, by, &step, &scope.scope()?, millis(now)).map_err(reject)?)
}

/// The view context of a task added at the bottom of a column.
#[wasm_bindgen(js_name = boardPrefill)]
pub fn board_prefill(
    by: JsValue,
    key: &str,
    project_id: Option<String>,
    scope: JsValue,
) -> Result<JsValue, JsError> {
    let by: Columns = read(by)?;
    let scope: BoardScope = read(scope)?;
    write(&board::prefill(by, key, project_id.as_deref(), &scope.scope()?).map_err(reject)?)
}

/// Starts a timer on a task: a paused one resumes, and unless `parallel` every other running
/// timer stops. Returns every entry it changed or created.
#[wasm_bindgen(js_name = startTimer)]
pub fn start_timer(
    entries: JsValue,
    task_id: &str,
    id: String,
    now: f64,
    parallel: bool,
) -> Result<JsValue, JsError> {
    let entries: Vec<TimeEntry> = read(entries)?;
    write(&time::start(&entries, task_id, id, millis(now), parallel).map_err(reject)?)
}

#[wasm_bindgen(js_name = pauseTimer)]
pub fn pause_timer(entry: JsValue, now: f64) -> Result<JsValue, JsError> {
    let entry: TimeEntry = read(entry)?;
    write(&time::pause(&entry, millis(now)).map_err(reject)?)
}

/// Resumes a paused timer; unless `parallel` every other running timer stops. Returns every
/// entry it changed.
#[wasm_bindgen(js_name = resumeTimer)]
pub fn resume_timer(
    entries: JsValue,
    id: &str,
    now: f64,
    parallel: bool,
) -> Result<JsValue, JsError> {
    let entries: Vec<TimeEntry> = read(entries)?;
    write(&time::resume(&entries, id, millis(now), parallel).map_err(reject)?)
}

#[wasm_bindgen(js_name = stopTimer)]
pub fn stop_timer(entry: JsValue, now: f64) -> Result<JsValue, JsError> {
    let entry: TimeEntry = read(entry)?;
    write(&time::stop(&entry, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = createEntry)]
pub fn create_entry(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewEntry = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = updateEntry)]
pub fn update_entry(entry: JsValue, patch: JsValue, now: f64) -> Result<JsValue, JsError> {
    let mut entry: TimeEntry = read(entry)?;
    let patch: EntryPatch = read(patch)?;
    entry.apply(patch, millis(now)).map_err(reject)?;
    write(&entry)
}

/// Milliseconds worked on an entry, up to `now` while it runs.
#[wasm_bindgen(js_name = entryDuration)]
pub fn entry_duration(entry: JsValue, now: f64) -> Result<f64, JsError> {
    let entry: TimeEntry = read(entry)?;
    // Durations are far below 2^53 milliseconds.
    Ok(entry.duration(millis(now)) as f64)
}

/// Time per task id (own, and with subtasks), for tasks with any time logged.
#[wasm_bindgen(js_name = timeTotals)]
pub fn time_totals(tasks: JsValue, entries: JsValue, now: f64) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let entries: Vec<TimeEntry> = read(entries)?;
    write(&time::totals(&tasks, &entries, millis(now)))
}

/// The day, week or month around `date`. `week_start` is 1 (Monday) to 7 (Sunday).
#[wasm_bindgen(js_name = timePeriod)]
pub fn time_period(period: JsValue, date: &str, week_start: u8) -> Result<JsValue, JsError> {
    let period: Period = read(period)?;
    let start = i8::try_from(week_start)
        .ok()
        .and_then(|day| jiff::civil::Weekday::from_monday_one_offset(day).ok())
        .ok_or_else(|| JsError::new("weekStart: must be 1 (Monday) to 7 (Sunday)"))?;
    write(&time::period(period, parse_date(date)?, start))
}

/// What a time report or CSV export covers.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimeScope {
    /// `YYYY-MM-DD`.
    from: String,
    /// `YYYY-MM-DD`.
    to: String,
    #[serde(default)]
    offset_minutes: i32,
    /// The current time in milliseconds.
    now: f64,
}

impl TimeScope {
    fn range(&self) -> Result<Range, JsError> {
        Ok(Range {
            from: parse_date(&self.from)?,
            to: parse_date(&self.to)?,
        })
    }
}

/// Time logged over a range of local dates, grouped by task, project or label.
#[wasm_bindgen(js_name = timeSummary)]
pub fn time_summary(
    tasks: JsValue,
    entries: JsValue,
    by: JsValue,
    scope: JsValue,
) -> Result<JsValue, JsError> {
    let tasks: Vec<Task> = read(tasks)?;
    let entries: Vec<TimeEntry> = read(entries)?;
    let by: By = read(by)?;
    let scope: TimeScope = read(scope)?;
    write(
        &time::summary(
            &tasks,
            &entries,
            scope.range()?,
            by,
            scope.offset_minutes,
            millis(scope.now),
        )
        .map_err(reject)?,
    )
}

/// Everything the CSV export names.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimeData {
    #[serde(default)]
    projects: Vec<Project>,
    #[serde(default)]
    labels: Vec<Label>,
    #[serde(default)]
    tasks: Vec<Task>,
    #[serde(default)]
    time_entries: Vec<TimeEntry>,
}

/// The entries overlapping the range as CSV (RFC 4180).
#[wasm_bindgen(js_name = timeCsv)]
pub fn time_csv(data: JsValue, scope: JsValue) -> Result<String, JsError> {
    let data: TimeData = read(data)?;
    let scope: TimeScope = read(scope)?;
    time::csv(
        &data.tasks,
        &data.projects,
        &data.labels,
        &data.time_entries,
        scope.range()?,
        scope.offset_minutes,
        millis(scope.now),
    )
    .map_err(reject)
}

/// Minutes in a typed duration (`45m`, `1h 30m`, `1:30`, `90`).
#[wasm_bindgen(js_name = parseDuration)]
pub fn parse_duration(text: &str) -> Result<u32, JsError> {
    time::parse_duration(text).map_err(reject)
}

// Sync accounts and membership (`docs/sync.md`, "Accounts").

#[wasm_bindgen(js_name = createAccount)]
pub fn create_account(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewAccount = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

#[wasm_bindgen(js_name = calendarTitle)]
pub fn calendar_title(value: &str) -> String {
    taskies_domain::commands::calendar_title(value)
}

/// Rejects an invalid plaintext sync record before it reaches local storage.
#[wasm_bindgen(js_name = checkSyncRecord)]
pub fn check_sync_record(kind: JsValue, data: JsValue, id: Option<String>) -> Result<(), JsError> {
    let kind: Kind = read(kind)?;
    let data = read(data)?;
    match id {
        Some(id) => kind.check_incoming(&id, &data),
        None => kind.check(&data),
    }
    .map_err(|error| JsError::new(&error))
}

/// The account of each record (`null` for local), in order.
#[wasm_bindgen(js_name = recordAccounts)]
pub fn record_accounts(records: JsValue, members: JsValue) -> Result<JsValue, JsError> {
    let records: Vec<Member> = read(records)?;
    let members: Members = read(members)?;
    write(&sync::accounts(&records, &members))
}

#[wasm_bindgen(js_name = moveToAccount)]
pub fn move_to_account(
    projects: JsValue,
    id: &str,
    account: Option<String>,
    now: f64,
) -> Result<JsValue, JsError> {
    let projects: Vec<Project> = read(projects)?;
    write(&sync::move_project(&projects, id, account.as_deref(), millis(now)).map_err(reject)?)
}

#[wasm_bindgen]
pub fn revive(input: JsValue, now: f64) -> Result<JsValue, JsError> {
    let input: Revival = read(input)?;
    write(&sync::revive(input, millis(now)))
}

/// The list a record belongs to: a project's own id, or the project of a section or task.
#[wasm_bindgen(js_name = listOf)]
pub fn list_of(kind: &str, data: JsValue) -> Result<Option<String>, JsError> {
    let data: serde_json::Value = read(data)?;
    Ok(Kind::parse(kind).and_then(|kind| sync::list_of(kind, &data).map(str::to_owned)))
}

/// Splits a record of a shared list into what its members see and what stays with its owner.
#[wasm_bindgen(js_name = splitShared)]
pub fn split_shared(kind: &str, data: JsValue) -> Result<JsValue, JsError> {
    let data: serde_json::Value = read(data)?;
    let parts = Kind::parse(kind).and_then(|kind| sync::split(kind, &data));
    write(&parts.ok_or_else(|| JsError::new("The record is not one of a list."))?)
}

/// Validates the parts of an incoming shared record and joins them.
#[wasm_bindgen(js_name = joinShared)]
pub fn join_shared(
    kind: JsValue,
    id: &str,
    list: &str,
    parts: JsValue,
) -> Result<JsValue, JsError> {
    let data = sync::join_incoming(read(kind)?, id, list, read(parts)?)
        .map_err(|error| JsError::new(&error))?;
    write(&data)
}

// Attachments (issue #5).

/// Checks a picked file's size and checksum and cleans its name and MIME type.
#[wasm_bindgen(js_name = createAttachment)]
pub fn create_attachment(input: JsValue, id: String, now: f64) -> Result<JsValue, JsError> {
    let input: NewAttachment = read(input)?;
    write(&input.create(id, millis(now)).map_err(reject)?)
}

/// The largest file one attachment may hold, in bytes.
#[wasm_bindgen(js_name = attachmentMaxSize)]
pub fn attachment_max_size() -> f64 {
    // 25 MiB fits a JavaScript number exactly.
    attachment::MAX_SIZE as f64
}

/// True for image types shown as thumbnails (never SVG).
#[wasm_bindgen(js_name = isPreviewable)]
pub fn is_previewable(mime_type: &str) -> bool {
    attachment::is_previewable(mime_type)
}
