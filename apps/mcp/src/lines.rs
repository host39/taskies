//! Fair shares of the hosted server (`docs/mcp.md`, "HTTP"). One tool runs at a time, and each
//! account has one call in front of it, so nobody waits behind all the calls of someone else.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError, Weak};

/// Requests that one account may have open. AI clients run about ten tools at once.
const OPEN: usize = 16;

/// The open requests of one account. The one that holds the lock is next in front of the tool.
pub(crate) type Line = Arc<tokio::sync::Mutex<()>>;

#[derive(Default)]
pub(crate) struct Lines(Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>);

impl Lines {
    /// Counts a request until its line is dropped, or refuses it.
    pub(crate) fn join(&self, account: &str) -> Option<Line> {
        let mut lines = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        lines.retain(|_, line| line.strong_count() > 0);
        let line = lines
            .get(account)
            .and_then(Weak::upgrade)
            .unwrap_or_default();
        if Arc::strong_count(&line) > OPEN {
            return None;
        }
        lines.insert(account.to_owned(), Arc::downgrade(&line));
        Some(line)
    }
}
