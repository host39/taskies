//! The real clock and id source of the composition root.

use std::time::{SystemTime, UNIX_EPOCH};

use taskies_core::{Clock, IdSource};
use uuid::Uuid;

pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| {
                i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
            })
    }
}

pub struct RandomIds;

impl IdSource for RandomIds {
    fn next(&self) -> String {
        Uuid::new_v4().to_string()
    }
}
