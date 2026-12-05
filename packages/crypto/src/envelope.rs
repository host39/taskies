//! Record envelopes: the encrypted `data` of a synced record.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroizing;

use crate::Random;
use crate::aad::{RECORD, frame};
use crate::encoding::{decode, decode_exact, encode};
use crate::error::CryptoError;
use crate::key::{DataKey, KID_SIZE, NONCE_SIZE, TAG_SIZE};

/// The format version in every envelope.
pub const VERSION: u8 = 1;
/// The record kind whose envelopes carry the encrypted file's size.
pub const ATTACHMENTS: &str = "attachments";
/// Plaintext JSON is padded with spaces to a multiple of this many bytes.
pub const PADDING: usize = 256;

/// `{ "e2ee": 1, "kid", "nonce", "ct" }`, plus `size` for attachments.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    pub e2ee: u8,
    pub kid: String,
    pub nonce: String,
    pub ct: String,
    /// Attachments only: bytes of the encrypted file, which the server checks on upload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub size: Option<u64>,
}

impl Envelope {
    /// True when `data` claims to be an envelope (has an `e2ee` field), well-formed or not.
    pub fn claims(data: &Value) -> bool {
        data.get("e2ee").is_some()
    }

    /// Reads and checks an envelope's shape: version, base64url values, a 24-byte nonce, a
    /// 16-byte key id, room for a tag, and `size` for attachments and only for them. The size
    /// range itself is the caller's rule.
    pub fn parse(kind: &str, data: &Value) -> Result<Self, CryptoError> {
        let envelope = Self::deserialize(data)
            .map_err(|error| CryptoError::invalid(format!("envelope: {error}")))?;
        if envelope.e2ee != VERSION {
            return Err(CryptoError::invalid(format!(
                "envelope: e2ee must be {VERSION}"
            )));
        }
        decode_exact::<KID_SIZE>(&envelope.kid, "envelope.kid")?;
        decode_exact::<NONCE_SIZE>(&envelope.nonce, "envelope.nonce")?;
        if decode(&envelope.ct, "envelope.ct")?.len() < TAG_SIZE {
            return Err(CryptoError::invalid("envelope.ct is too short"));
        }
        match (kind == ATTACHMENTS, envelope.size) {
            (true, None) => Err(CryptoError::invalid("envelope.size is required")),
            (false, Some(_)) => Err(CryptoError::invalid("envelope.size is for attachments")),
            _ => Ok(envelope),
        }
    }

    /// Encrypts a record's data for `kind` and `id`. `size` is the encrypted file's size, for
    /// attachments.
    pub fn seal(
        key: &DataKey,
        kid: &str,
        kind: &str,
        id: &str,
        data: &Value,
        size: Option<u64>,
        source: &mut dyn Random,
    ) -> Result<Self, CryptoError> {
        let mut json = Zeroizing::new(
            serde_json::to_vec(data)
                .map_err(|error| CryptoError::invalid(format!("record: {error}")))?,
        );
        let padded = json.len().div_ceil(PADDING).max(1) * PADDING;
        json.resize(padded, b' ');
        let aad = frame(RECORD, &[kid.as_bytes(), kind.as_bytes(), id.as_bytes()]);
        let (nonce, ct) = key.seal(source, &json, &aad);
        Ok(Self {
            e2ee: VERSION,
            kid: kid.to_owned(),
            nonce: encode(&nonce),
            ct: encode(&ct),
            size,
        })
    }

    /// Decrypts the data of record `kind` / `id` with `key`, whose id is `kid`.
    pub fn open(
        &self,
        key: &DataKey,
        kid: &str,
        kind: &str,
        id: &str,
    ) -> Result<Value, CryptoError> {
        if self.kid != kid {
            return Err(CryptoError::OtherKey);
        }
        let nonce = decode_exact::<NONCE_SIZE>(&self.nonce, "envelope.nonce")?;
        let ct = decode(&self.ct, "envelope.ct")?;
        let aad = frame(RECORD, &[kid.as_bytes(), kind.as_bytes(), id.as_bytes()]);
        let json = Zeroizing::new(key.open(&nonce, &ct, &aad)?);
        serde_json::from_slice(&json).map_err(|_| CryptoError::Damaged)
    }
}
