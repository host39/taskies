use thiserror::Error;

/// Why an operation failed, in words the app can show.
#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum CryptoError {
    /// Decryption failed: the data was damaged or changed, or was made for another record.
    #[error("The encrypted data is damaged or was changed.")]
    Damaged,
    /// The data was encrypted with another key than the one given.
    #[error("The data was encrypted with another key.")]
    OtherKey,
    /// The keyring's seal does not verify with the device's key.
    #[error("The encryption keyring on the server does not match this device's key.")]
    Forged,
    /// A value does not have the expected shape.
    #[error("{0}")]
    Invalid(String),
}

impl CryptoError {
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }
}
