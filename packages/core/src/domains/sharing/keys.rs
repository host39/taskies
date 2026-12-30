//! Carries the key change from the caller to sharing storage.

use std::{any::Any, fmt};

use crate::shared::errors::{DomainError, DomainResult};

/// The key change to run in the same transaction as a sharing membership change.
pub struct KeyStep(Option<Box<dyn Any + Send>>);

impl KeyStep {
    pub fn none() -> Self {
        Self(None)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_none()
    }

    pub fn new<T: Any + Send>(step: T) -> Self {
        Self(Some(Box::new(step)))
    }

    /// An unexpected adapter type is an error so the membership cannot change on its own.
    pub fn take<T: Any>(self) -> DomainResult<Option<T>> {
        self.0
            .map(|step| {
                step.downcast::<T>().map(|step| *step).map_err(|_| {
                    DomainError::internal("sharing.keys.step.invalid", "unexpected key step type")
                })
            })
            .transpose()
    }
}

impl fmt::Debug for KeyStep {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("KeyStep")
    }
}
