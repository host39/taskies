use jiff::civil::{Date, DateTime, Time};
use serde::{Deserialize, Serialize};

use crate::model::Task;
use crate::reminders::Options;
use crate::views;

/// The device's daily summary is off until a local time is chosen.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SummarySchedule {
    #[cfg_attr(feature = "ts", ts(type = "string", optional))]
    pub time: Option<Time>,
    /// The latest scheduled day successfully delivered on this device.
    #[cfg_attr(feature = "ts", ts(type = "string", optional))]
    pub last_delivered: Option<Date>,
}

/// Open task IDs in input order, grouped by the date of delivery.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct DailySummary {
    /// Save this day after delivery, even when quiet hours moved delivery past midnight.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub day: Date,
    #[cfg_attr(feature = "ts", ts(type = "string"))]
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
