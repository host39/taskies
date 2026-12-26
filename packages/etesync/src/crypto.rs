//! Etebase's key hierarchy: one `CryptoManager` per key and context, with five subkeys, and the
//! login and identity key pairs. The main key comes from the password; it opens the account key
//! (context `Acct`), which opens each collection's key (`Col`), from which every item's key is
//! derived (`ColItem`).

use std::fmt;

use ed25519_dalek::{Signer, SigningKey};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

use crate::error::EtesyncError;
use crate::sodium::{self, Hasher, KEY_SIZE, NONCE_SIZE};

pub const MAIN: &[u8; 8] = b"Main    ";
pub const ACCOUNT: &[u8; 8] = b"Acct    ";
pub const COLLECTION: &[u8; 8] = b"Col     ";
pub const ITEM: &[u8; 8] = b"ColItem ";

/// Fills a buffer with random bytes; the caller's source (`getrandom` in the browser).
pub type Fill<'a> = &'a mut dyn FnMut(&mut [u8]);

/// The subkeys of one key in one context.
pub struct Keys {
    cipher: [u8; KEY_SIZE],
    mac: [u8; KEY_SIZE],
    /// The seed of the login key pair (main context only).
    pub seed: [u8; KEY_SIZE],
    derivation: [u8; KEY_SIZE],
    deterministic: [u8; KEY_SIZE],
}

impl fmt::Debug for Keys {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Keys").finish_non_exhaustive()
    }
}

impl Drop for Keys {
    fn drop(&mut self) {
        self.cipher.zeroize();
        self.mac.zeroize();
        self.seed.zeroize();
        self.derivation.zeroize();
        self.deterministic.zeroize();
    }
}

impl Keys {
    pub fn new(key: &[u8; KEY_SIZE], context: &[u8; 8]) -> Self {
        Self {
            cipher: sodium::kdf(key, 1, context),
            mac: sodium::kdf(key, 2, context),
            seed: sodium::kdf(key, 3, context),
            derivation: sodium::kdf(key, 4, context),
            deterministic: sodium::kdf(key, 5, context),
        }
    }

    pub fn encrypt(&self, message: &[u8], aad: &[u8], fill: Fill) -> Result<Vec<u8>, EtesyncError> {
        let mut nonce = [0; NONCE_SIZE];
        fill(&mut nonce);
        sodium::seal(&self.cipher, &nonce, message, aad)
    }

    pub fn decrypt(&self, sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>, EtesyncError> {
        sodium::open(&self.cipher, sealed, aad)
    }

    /// Encrypts with the tag apart: `(tag, nonce and ciphertext)`.
    pub fn encrypt_detached(
        &self,
        message: &[u8],
        aad: &[u8],
        fill: Fill,
    ) -> Result<([u8; 16], Vec<u8>), EtesyncError> {
        let mut nonce = [0; NONCE_SIZE];
        fill(&mut nonce);
        sodium::seal_detached(&self.cipher, &nonce, message, aad)
    }

    pub fn decrypt_detached(
        &self,
        sealed: &[u8],
        tag: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, EtesyncError> {
        sodium::open_detached(&self.cipher, sealed, tag, aad)
    }

    /// The same message always gives the same ciphertext: the nonce is its MAC.
    pub fn deterministic_encrypt(&self, message: &[u8]) -> Result<Vec<u8>, EtesyncError> {
        let mac = self.mac(message);
        let mut nonce = [0; NONCE_SIZE];
        nonce.copy_from_slice(&mac[..NONCE_SIZE]);
        sodium::seal(&self.deterministic, &nonce, message, &[])
    }

    pub fn deterministic_decrypt(&self, sealed: &[u8]) -> Result<Vec<u8>, EtesyncError> {
        sodium::open(&self.deterministic, sealed, &[])
    }

    /// The key of a child (an item of a collection) from its uid.
    pub fn subkey(&self, salt: &[u8]) -> Result<[u8; KEY_SIZE], EtesyncError> {
        sodium::hash(&self.derivation, Some(salt))
    }

    pub fn mac(&self, message: &[u8]) -> [u8; 32] {
        sodium::hash(message, Some(&self.mac)).unwrap_or_default()
    }

    pub fn hasher(&self) -> Hasher {
        Hasher::new(Some(&self.mac))
    }
}

/// The login key pair (Ed25519) from the main key's seed: signs the login challenge.
pub fn sign(seed: &[u8; KEY_SIZE], message: &[u8]) -> Vec<u8> {
    SigningKey::from_bytes(seed)
        .sign(message)
        .to_bytes()
        .to_vec()
}

/// The login public key for a seed.
pub fn login_key(seed: &[u8; KEY_SIZE]) -> [u8; 32] {
    SigningKey::from_bytes(seed).verifying_key().to_bytes()
}

/// The identity public key (X25519, `crypto_box`) for a private key.
pub fn identity_key(private: &[u8; KEY_SIZE]) -> [u8; 32] {
    PublicKey::from(&StaticSecret::from(*private)).to_bytes()
}
