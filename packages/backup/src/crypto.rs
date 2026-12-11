//! Password encryption of a whole backup with age (<https://age-encryption.org>): an scrypt
//! passphrase recipient, ChaCha20-Poly1305 payload. Encrypted backups are standard age files,
//! so the `age` / `rage` command line tools can open them too.

use std::io::{Read, Write};
use std::iter;

use age::pq;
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

/// Encrypts `bytes` to an age post-quantum public key (`age1pq1...`, ML-KEM-768 with X25519): server backups, which the
/// operator's key opens (`docs/backup.md`, "Server Backups").
pub fn seal(bytes: &[u8], recipient: &str) -> Result<Vec<u8>, BackupError> {
    let recipient: pq::Recipient = recipient
        .trim()
        .parse()
        .map_err(|error: &str| BackupError::Write(format!("the backup key is invalid: {error}")))?;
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

/// Decrypts a file [`seal`] wrote, with the age post-quantum secret key (`AGE-SECRET-KEY-PQ-1...`).
pub fn unseal(bytes: &[u8], identity: &str) -> Result<Vec<u8>, BackupError> {
    let identity: pq::Identity = identity.trim().parse().map_err(|error: &str| {
        BackupError::invalid(format!("the backup key is invalid: {error}"))
    })?;
    let decryptor = Decryptor::new(bytes).map_err(|_| BackupError::NotBackup)?;
    let mut reader = decryptor
        .decrypt(iter::once(&identity as &dyn age::Identity))
        .map_err(|_| BackupError::invalid("it does not open with this server's backup key"))?;
    let mut output = Vec::with_capacity(bytes.len());
    reader
        .read_to_end(&mut output)
        .map_err(|_| BackupError::invalid("it does not open with this server's backup key"))?;
    Ok(output)
}

/// The public key of an age post-quantum secret key, or `None` when it is not one.
pub fn recipient(identity: &str) -> Option<String> {
    identity
        .trim()
        .parse::<pq::Identity>()
        .ok()
        .map(|identity| identity.to_public().to_string())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_to_a_key_and_opens_with_it() {
        let identity = pq::Identity::generate();
        let secret = age::secrecy::ExposeSecret::expose_secret(&identity.to_string()).to_owned();
        let public = recipient(&secret).expect("a valid key");
        let sealed = seal(b"zip bytes", &public).expect("seal");
        assert!(is_encrypted(&sealed));
        assert_eq!(unseal(&sealed, &secret).expect("unseal"), b"zip bytes");
        let other = pq::Identity::generate();
        let other = age::secrecy::ExposeSecret::expose_secret(&other.to_string()).to_owned();
        assert!(unseal(&sealed, &other).is_err());
        assert!(recipient("not a key").is_none());
        assert!(seal(b"x", "age1nope").is_err());
    }
}
