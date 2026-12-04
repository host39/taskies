//! Password encryption of a whole backup with age (<https://age-encryption.org>): an scrypt
//! passphrase recipient, ChaCha20-Poly1305 payload. Encrypted backups are standard age files,
//! so the `age` / `rage` command line tools can open them too.

use std::io::{Read, Write};
use std::iter;

use age::scrypt::{Identity, Recipient};
use age::secrecy::SecretString;
use age::{DecryptError, Decryptor, Encryptor};

use crate::error::BackupError;

/// Every binary age file starts with this line.
const HEADER: &[u8] = b"age-encryption.org/v1\n";

/// The scrypt work factor of new backups (`N = 2^18`, 256 MiB, about a second): fixed rather
/// than measured, so a backup written on a fast desktop still opens on a phone.
pub const WORK_FACTOR: u8 = 18;

/// The largest work factor accepted when opening a file (`N = 2^20`, 1 GiB), so a hostile file
/// cannot make the app work for hours.
const MAX_WORK_FACTOR: u8 = 20;

/// True when `bytes` are an age encrypted file.
pub fn is_encrypted(bytes: &[u8]) -> bool {
    bytes.starts_with(HEADER)
}

pub(crate) fn encrypt(
    bytes: &[u8],
    password: &str,
    work_factor: u8,
) -> Result<Vec<u8>, BackupError> {
    if password.is_empty() {
        return Err(BackupError::Write("the password is empty".to_owned()));
    }
    let mut recipient = Recipient::new(SecretString::from(password.to_owned()));
    recipient.set_work_factor(work_factor.clamp(1, MAX_WORK_FACTOR));
    let encryptor = Encryptor::with_recipients(iter::once(&recipient as &dyn age::Recipient))
        .map_err(BackupError::write)?;
    let mut output = Vec::with_capacity(bytes.len() + 256);
    let mut writer = encryptor
        .wrap_output(&mut output)
        .map_err(BackupError::write)?;
    writer.write_all(bytes).map_err(BackupError::write)?;
    writer.finish().map_err(BackupError::write)?;
    Ok(output)
}

pub(crate) fn decrypt(bytes: &[u8], password: &str) -> Result<Vec<u8>, BackupError> {
    let decryptor = Decryptor::new(bytes).map_err(|_| BackupError::NotBackup)?;
    if !decryptor.is_scrypt() {
        return Err(BackupError::invalid(
            "it is encrypted to a key, not with a password",
        ));
    }
    let mut identity = Identity::new(SecretString::from(password.to_owned()));
    identity.set_max_work_factor(MAX_WORK_FACTOR);
    let mut reader = decryptor
        .decrypt(iter::once(&identity as &dyn age::Identity))
        .map_err(|error| match error {
            DecryptError::ExcessiveWork { .. } => {
                BackupError::invalid("its password protection is too costly to open")
            }
            _ => BackupError::WrongPassword,
        })?;
    let mut output = Vec::with_capacity(bytes.len());
    reader
        .read_to_end(&mut output)
        .map_err(|_| BackupError::WrongPassword)?;
    Ok(output)
}
