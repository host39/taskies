//! What can go wrong, in words a person (or the model reading a tool result) can act on.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum BridgeError {
    /// No session is saved on this device.
    #[error("Not signed in to Taskies.")]
    SignedOut,
    /// The server refused the session token.
    #[error("The Taskies session expired or was ended.")]
    Expired,
    /// The account has a vault, and this device holds no key for it.
    #[error("Only your devices can open this account, and it is locked on this device.")]
    Locked,
    /// The server's vault does not belong to the key this device holds, or the server says
    /// there is no vault any more. A person must confirm by signing in again.
    #[error("The account's encryption key changed.")]
    KeyChanged,
    /// An account reset ended the vault this device remembers.
    #[error("This account started over. Sign in again to set up the device.")]
    StartedOver,
    /// The sharing state went back to an earlier revision or history.
    #[error(
        "The server has an older copy of this account than this device. Somebody may have restored a backup."
    )]
    Restored,
    /// The vault failed its seal or went back to an older epoch.
    #[error(
        "The server sent encryption keys that do not verify, so nothing was read or written. Check the account in the Taskies app."
    )]
    Tampered,
    /// No app has made the account's key vault yet.
    #[error("This account is not set up yet. Sign in once in the Taskies app, then try again.")]
    NotSetUp,
    /// The account needs a second sign-in step (two-factor authentication), which this
    /// client does not offer.
    #[error("This account needs a second sign-in step, which is not offered here.")]
    SecondStep,
    /// A wrong passphrase or recovery key.
    #[error("That did not unlock the vault. Check the passphrase or recovery key and try again.")]
    WrongSecret,
    /// A recovery key with a typo.
    #[error("That recovery key has a typo (its checksum does not match).")]
    RecoveryTypo,
    /// The vault has no slot this tool can open.
    #[error("{0}")]
    NoSlot(String),
    /// A bad argument on the command line or a bad server address.
    #[error("{0}")]
    Usage(String),
    /// The server answered with an error.
    #[error("The Taskies server answered {status}: {message}")]
    Server { status: u16, message: String },
    /// The server refused a request, or sent an answer that cannot be used.
    #[error("The Taskies server refused: {0}")]
    Refused(String),
    /// The network or TLS failed.
    #[error("Could not reach the Taskies server: {0}")]
    Network(String),
    /// A sync response was lost or incomplete after a tool submitted writes.
    #[error(
        "Some or all changes may already be saved. Read the affected records before retrying this tool call."
    )]
    WriteUnconfirmed,
    /// The OS secret store failed.
    #[error("The secret store failed: {0}")]
    Store(String),
    /// Anything else, without secrets.
    #[error("{0}")]
    Internal(String),
}

pub type BridgeResult<T> = Result<T, BridgeError>;

impl From<rsauth::vault::VaultError> for BridgeError {
    fn from(error: rsauth::vault::VaultError) -> Self {
        use rsauth::vault::VaultError;
        match error {
            VaultError::WrongSecret => Self::WrongSecret,
            VaultError::RecoveryTypo => Self::RecoveryTypo,
            VaultError::StartedOver => Self::StartedOver,
            VaultError::Unproven | VaultError::EndToEnd => Self::KeyChanged,
            VaultError::Seal | VaultError::Rollback | VaultError::Damaged => Self::Tampered,
            other => Self::Internal(other.to_string()),
        }
    }
}
