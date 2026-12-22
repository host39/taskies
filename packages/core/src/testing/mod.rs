//! In-memory fakes of the repository ports, for tests here and (with the `testing` feature) in
//! other crates.

pub mod e2ee;
mod memory_backups;
mod memory_blobs;
mod memory_records;
mod memory_shares;
pub mod sharing;
mod time;

pub use crate::testing::memory_backups::MemoryBackups;
pub use crate::testing::memory_blobs::MemoryBlobs;
pub use crate::testing::memory_records::MemoryRecords;
pub use crate::testing::time::{CountingIds, FixedClock};
