//! Built-in views that pick tasks by date. The filter query language (`crate::filter`) offers
//! the same views as `today | overdue`, `next 7 days` and `overdue`.

use jiff::civil::Date;

use crate::model::Task;

/// Open tasks due today or earlier (overdue ones included), like Todoist's Today.
pub fn today(task: &Task, today: Date) -> bool {
    !task.is_completed() && task.due.is_some_and(|due| due.date <= today)
}

/// Open tasks due from `start` through the `days` days after it.
pub fn upcoming(task: &Task, start: Date, days: i32) -> bool {
    let Some(due) = task.due else {
        return false;
    };
    let end = start.saturating_add(jiff::Span::new().days(days));
    !task.is_completed() && due.date >= start && due.date <= end
}

/// Open tasks due before `today`.
pub fn overdue(task: &Task, today: Date) -> bool {
    !task.is_completed() && task.due.is_some_and(|due| due.date < today)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::NewTask;
    use crate::model::Due;
    use jiff::civil::date;

    fn task(due: Option<Date>) -> Task {
        NewTask {
            project_id: "inbox".to_owned(),
            title: "Task".to_owned(),
            due: due.map(Due::day),
            ..NewTask::default()
        }
        .create("t".to_owned(), 1)
        .expect("valid")
    }

    #[test]
    fn today_includes_overdue_but_not_future_or_undated() {
        let day = date(2026, 12, 4);
        assert!(today(&task(Some(day)), day));
        assert!(today(&task(Some(date(2026, 12, 1))), day));
        assert!(!today(&task(Some(date(2026, 12, 5))), day));
        assert!(!today(&task(None), day));
    }

    #[test]
    fn completed_tasks_leave_every_view() {
        let day = date(2026, 12, 4);
        let mut done = task(Some(day));
        done.complete(2);
        assert!(!today(&done, day));
        assert!(!upcoming(&done, day, 7));
        assert!(!overdue(&done, day));
    }

    #[test]
    fn upcoming_covers_the_next_days_inclusive() {
        let day = date(2026, 12, 4);
        assert!(upcoming(&task(Some(day)), day, 7));
        assert!(upcoming(&task(Some(date(2026, 12, 11))), day, 7));
        assert!(!upcoming(&task(Some(date(2026, 12, 12))), day, 7));
        assert!(!upcoming(&task(Some(date(2026, 12, 3))), day, 7));
    }
}
