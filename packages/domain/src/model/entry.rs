use serde::{Deserialize, Serialize};

use crate::model::Timestamp;

/// Time spent on a task (issue #17): a span from `started_at` to `ended_at`, less the time it
/// was paused. A running timer is an entry without `ended_at`, so it survives app restarts and
/// its elapsed time always comes from the stored start, never from a live counter. New fields
/// are added with `#[serde(default)]` so stored data from older versions keeps loading.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TimeEntry {
    pub id: String,
    pub task_id: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub started_at: Timestamp,
    /// When the entry ended; absent while the timer runs.
    #[cfg_attr(feature = "ts", ts(type = "number | null"))]
    #[serde(default)]
    pub ended_at: Option<Timestamp>,
    /// When a running timer was paused; absent unless it is paused right now.
    #[cfg_attr(feature = "ts", ts(type = "number | null"))]
    #[serde(default)]
    pub paused_at: Option<Timestamp>,
    /// Milliseconds the entry spent paused before its latest resume (or before it ended).
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    #[serde(default)]
    pub paused_ms: i64,
    #[serde(default)]
    pub note: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
}

impl TimeEntry {
    /// True while the timer runs, paused or not.
    pub fn is_running(&self) -> bool {
        self.ended_at.is_none()
    }

    pub fn is_paused(&self) -> bool {
        self.is_running() && self.paused_at.is_some()
    }

    /// Milliseconds worked: from start to end (or `now` while running), less paused time.
    /// Never negative, even when the clock went back.
    pub fn duration(&self, now: Timestamp) -> i64 {
        let end = self.ended_at.unwrap_or(now);
        let pausing = self.paused_at.map_or(0, |paused| (end - paused).max(0));
        (end - self.started_at - self.paused_ms - pausing).max(0)
    }
}
