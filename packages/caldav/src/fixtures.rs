//! Calendar objects in the styles real servers and clients write, for tests.

pub(crate) const NEXTCLOUD: &str = include_str!("../tests/fixtures/nextcloud.ics");
pub(crate) const RADICALE: &str = include_str!("../tests/fixtures/radicale.ics");
pub(crate) const TASKS_ORG: &str = include_str!("../tests/fixtures/tasksorg.ics");
pub(crate) const ICLOUD: &str = include_str!("../tests/fixtures/icloud.ics");
pub(crate) const UNSUPPORTED: &str = include_str!("../tests/fixtures/unsupported.ics");

pub(crate) const FIXTURES: [&str; 5] = [NEXTCLOUD, RADICALE, TASKS_ORG, ICLOUD, UNSUPPORTED];
