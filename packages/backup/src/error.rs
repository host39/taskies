use thiserror::Error;

/// Why a backup could not be written or read. Messages are safe to show to the user; nothing has
/// been changed when one is returned.
#[derive(Clone, Debug, Eq, Error, PartialEq)]
#[non_exhaustive]
pub enum BackupError {
    /// The file is encrypted and no password was given.
    #[error("This backup is encrypted. Enter its password to open it.")]
    PasswordRequired,
    /// The password does not open the file.
    #[error("The password is wrong, or the backup is damaged.")]
    WrongPassword,
    /// The file is neither a Taskies backup nor an encrypted one.
    #[error("This file is not a Taskies backup.")]
    NotBackup,
    /// A file the manifest needs is missing from the archive.
    #[error("The backup is incomplete: {0} is missing.")]
    Missing(String),
    /// A file does not match the checksum or size in the manifest.
    #[error("The backup is damaged: {0} does not match its checksum.")]
    Checksum(String),
    /// The backup was written by a newer (or unknown) format version.
    #[error(
        "This backup uses format version {found}; this version of Taskies reads versions 1 to {supported}. Update Taskies to import it."
    )]
    Version { found: u64, supported: u32 },
    /// The JSON does not have the shape the format describes.
    #[error("The backup is damaged: {0}")]
    Invalid(String),
    /// The data and files pass the limits of an archive.
    #[error("There is more data than a backup can hold.")]
    TooLarge,
    /// Writing the archive or encrypting it failed.
    #[error("Could not write the backup: {0}")]
    Write(String),
}

impl BackupError {
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }

    pub(crate) fn write(error: impl std::fmt::Display) -> Self {
        Self::Write(error.to_string())
    }
}
