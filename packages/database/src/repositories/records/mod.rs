mod sqlx_record_repository;

pub use crate::repositories::records::sqlx_record_repository::SqlxRecordRepository;
pub(crate) use crate::repositories::records::sqlx_record_repository::{
    lock_error, lock_users, role_of,
};
