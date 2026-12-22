//! What can go wrong, in words a person (or the model reading a tool result) can act on.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum BridgeError {
    /// No profile is saved on this device.
    #[error("Not signed in. Run `taskies-mcp login` in a terminal first.")]
    SignedOut,
    /// The server refused the session token.
    #[error("The Taskies session expired or was revoked. Run `taskies-mcp login` again.")]
    Expired,
    /// The account has a vault, and this device holds no key for it.
    #[error(
        "This account is end-to-end encrypted and this device is locked. Run `taskies-mcp login` in a terminal to unlock it."
    )]
    Locked,
    /// The server's vault does not belong to the key this device holds, or the server says
    /// there is no vault any more. A person must confirm by signing in again.
    #[error(
        "The account's encryption key changed or encryption was turned off on the server. Run `taskies-mcp login` again to confirm."
    )]
    KeyChanged,
    /// The vault failed its seal or went back to an older epoch.
    #[error(
        "The server sent encryption keys that do not verify, so nothing was read or written. Check the account in the Taskies app."
    )]
    Tampered,
    /// The account needs a second sign-in step (two-factor authentication), which no sign-in
    /// here offers yet.
    #[error("This account needs a second sign-in step, which taskies-mcp does not offer yet.")]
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
            VaultError::Unproven => Self::KeyChanged,
            VaultError::Seal | VaultError::Rollback | VaultError::Damaged => Self::Tampered,
            other => Self::Internal(other.to_string()),
        }
    }
}
