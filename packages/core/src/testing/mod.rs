//! In-memory fakes of the repository ports, for tests here and (with the `testing` feature) in
//! other crates.

mod memory_records;

pub use crate::testing::memory_records::MemoryRecords;
