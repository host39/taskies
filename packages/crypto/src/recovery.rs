//! The recovery key: 32 random bytes and a 2-byte checksum (the start of their SHA-256), in
//! Crockford base32, in groups of five. Case, spaces and dashes do not matter; `I` and `L`
//! read as `1`, `O` as `0`.

use data_encoding::{Encoding, Specification};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::CryptoError;
use crate::key::{DataKey, KEY_SIZE};
use crate::{Random, random};

const CHECKSUM: usize = 2;
const GROUP: usize = 5;

fn alphabet() -> Encoding {
    let mut spec = Specification::new();
    spec.symbols.push_str("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
    spec.translate.from.push_str("abcdefghjkmnpqrstvwxyzIiLlOo");
    spec.translate.to.push_str("ABCDEFGHJKMNPQRSTVWXYZ111100");
    spec.ignore.push_str("- \t\r\n");
    spec.check_trailing_bits = true;
    spec.encoding()
        .expect("the Crockford alphabet is a valid specification")
}

fn checksum(key: &[u8]) -> [u8; CHECKSUM] {
    let digest = Sha256::digest(key);
    [digest[0], digest[1]]
}

/// A new random recovery key.
pub fn generate(source: &mut dyn Random) -> DataKey {
    DataKey::new(random(source))
}

/// The key as the user writes it down: `XXXXX-XXXXX-...` (11 groups).
pub fn format(key: &DataKey) -> String {
    let mut bytes = Zeroizing::new(Vec::with_capacity(KEY_SIZE + CHECKSUM));
    bytes.extend_from_slice(key.bytes());
    bytes.extend_from_slice(&checksum(key.bytes()));
    let text = Zeroizing::new(alphabet().encode(&bytes));
    text.as_bytes()
        .chunks(GROUP)
        .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
        .collect::<Vec<_>>()
        .join("-")
}

/// Reads a typed recovery key. A wrong checksum is [`CryptoError::RecoveryTypo`].
pub fn parse(text: &str) -> Result<DataKey, CryptoError> {
    let bytes = Zeroizing::new(
        alphabet()
            .decode(text.trim().as_bytes())
            .map_err(|_| CryptoError::RecoveryTypo)?,
    );
    if bytes.len() != KEY_SIZE + CHECKSUM {
        return Err(CryptoError::RecoveryTypo);
    }
    let (key, sum) = bytes.split_at(KEY_SIZE);
    if sum != checksum(key) {
        return Err(CryptoError::RecoveryTypo);
    }
    let mut out = [0u8; KEY_SIZE];
    out.copy_from_slice(key);
    Ok(DataKey::new(out))
}
