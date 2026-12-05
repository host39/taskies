//! The clock and the id source: the composition root supplies them, so services stay testable.

/// The current time in UTC milliseconds.
pub trait Clock: Send + Sync {
    fn now(&self) -> i64;
}

/// New record ids.
pub trait IdSource: Send + Sync {
    fn next(&self) -> String;
}
