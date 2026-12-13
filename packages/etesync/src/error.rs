use thiserror::Error;

/// Why EteSync data could not be read or made. Messages are safe to show next to the account.
#[derive(Clone, Debug, Eq, Error, PartialEq)]
#[non_exhaustive]
pub enum EtesyncError {
    /// Encryption, decryption or a signature failed: a wrong password or key, or changed data.
    #[error("{0}")]
    Crypto(String),
    /// A MessagePack body could not be read or written.
    #[error("server data: {0}")]
    Format(String),
}

impl EtesyncError {
    pub fn crypto(message: impl Into<String>) -> Self {
        Self::Crypto(message.into())
    }

    pub fn format(message: impl Into<String>) -> Self {
        Self::Format(message.into())
    }
}
