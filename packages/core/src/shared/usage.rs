//! How often an account may do something in a stretch of time.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use uuid::Uuid;

/// Counts in memory, per process: a restart starts over.
#[derive(Debug)]
pub struct UsageLimit {
    most: u32,
    span: Duration,
    accounts: Mutex<HashMap<Uuid, Window>>,
}

#[derive(Debug)]
struct Window {
    start: Instant,
    used: u32,
}

impl UsageLimit {
    /// Allows `most` uses for each account within `span`, which begins with the first one.
    pub fn new(most: u32, span: Duration) -> Self {
        Self {
            most,
            span,
            accounts: Mutex::default(),
        }
    }

    /// Counts one use of `account` at `now`, or answers how long it has to wait for the next one.
    pub fn count(&self, account: Uuid, now: Instant) -> Result<(), Duration> {
        let mut accounts = self.accounts.lock().unwrap_or_else(PoisonError::into_inner);
        accounts.retain(|_, window| now.duration_since(window.start) < self.span);
        let window = accounts.entry(account).or_insert(Window {
            start: now,
            used: 0,
        });
        if window.used >= self.most {
            return Err(self.span.saturating_sub(now.duration_since(window.start)));
        }
        window.used += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_an_account_past_the_limit_until_the_span_ends() {
        let span = Duration::from_secs(600);
        let limit = UsageLimit::new(2, span);
        let (account, other) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let start = Instant::now();
        let later = start + Duration::from_secs(60);
        limit.count(account, start).expect("the first use");
        limit.count(account, later).expect("the last use");
        assert_eq!(limit.count(account, later), Err(Duration::from_secs(540)));
        limit.count(other, later).expect("counted on its own");

        limit.count(account, start + span).expect("a new span");
        let accounts = limit.accounts.lock().expect("accounts");
        assert_eq!(accounts.len(), 2);
        drop(accounts);
        limit.count(other, start + span * 3).expect("another span");
        let accounts = limit.accounts.lock().expect("accounts");
        assert!(accounts.keys().eq([&other]), "forgets ended spans");
    }
}
