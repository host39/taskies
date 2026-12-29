use jiff::civil::{Date, DateTime, Time};

use crate::model::Task;
use crate::reminders::Options;
use crate::views;

/// The device's daily summary is off until a local time is chosen.
#[derive(Clone, Copy, Debug, Default)]
pub struct SummarySchedule {
    pub time: Option<Time>,
    /// The latest scheduled day successfully delivered on this device.
    pub last_delivered: Option<Date>,
}

/// Open task IDs in input order, grouped by the date of delivery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DailySummary {
    /// Save this day after delivery, even when quiet hours moved delivery past midnight.
    pub day: Date,
    pub at: DateTime,
    pub overdue: Vec<String>,
    pub today: Vec<String>,
}

impl SummarySchedule {
    /// Plan one local day. Callers resolve the delivery time on the device clock
    /// and recheck current tasks before sending the notification.
    pub fn plan(&self, tasks: &[Task], day: Date, options: &Options) -> Option<DailySummary> {
        let time = self.time?;
        if self.last_delivered.is_some_and(|last| day <= last) {
            return None;
        }
        let at = options.delivery(day.to_datetime(time));
        let mut overdue = Vec::new();
        let mut today = Vec::new();
        for task in tasks {
            if views::overdue(task, at.date()) {
                overdue.push(task.id.clone());
            } else if views::today(task, at.date()) {
                today.push(task.id.clone());
            }
        }
        if overdue.is_empty() && today.is_empty() {
            return None;
        }
        Some(DailySummary {
            day,
            at,
            overdue,
            today,
        })
    }
}
