//! Signing in to an Etebase server: the login challenge signed with the key pair of the main key,
//! the account key the server keeps sealed under the main key, and the signup of a user the
//! server knows but has not set up (`user_not_init`).

use serde::{Deserialize, Serialize};

use crate::crypto::{self, ACCOUNT, Fill, Keys, MAIN};
use crate::error::EtesyncError;
use crate::sodium::{self, KEY_SIZE};
use crate::wire::{self, ChallengeIn, ChallengeOut, Login, LoginOut, LoginResponse, Signup, User};

/// The account salt's size at signup; only its first 16 bytes stretch the password.
pub const SALT_SIZE: usize = 32;

/// What `login_challenge/` answers: a challenge to sign and the salt of the password.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Challenge {
    pub challenge: Vec<u8>,
    pub salt: Vec<u8>,
    pub version: u8,
}

/// A signed-in account: the token for `Authorization: Token …` and the account key.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Session {
    pub token: String,
    pub username: String,
    pub account_key: [u8; KEY_SIZE],
}

/// An error body of the server (`{code, detail}`).
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Refusal {
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub detail: String,
}

/// The code the server answers a login challenge with for a user it has not set up.
pub const NOT_INIT: &str = "user_not_init";

pub fn challenge_body(username: &str) -> Vec<u8> {
    wire::encode(&ChallengeIn { username })
}

pub fn read_challenge(bytes: &[u8]) -> Result<Challenge, EtesyncError> {
    let out: ChallengeOut = wire::decode(bytes)?;
    Ok(Challenge {
        challenge: out.challenge.into_vec(),
        salt: out.salt.into_vec(),
        version: out.version,
    })
}

/// The main key from the password and the account's salt: Argon2id with 256 MiB, so run it
/// away from the UI thread.
pub fn main_key(salt: &[u8], password: &str) -> Result<[u8; KEY_SIZE], EtesyncError> {
    sodium::derive_key(salt, password)
}

/// The body of `login/`: the challenge, the server's host name and the action, signed with the
/// login key of the main key.
pub fn login_body(
    main_key: &[u8; KEY_SIZE],
    username: &str,
    challenge: &[u8],
    host: &str,
) -> Vec<u8> {
    let response = wire::encode(&LoginResponse {
        username,
        challenge,
        host,
        action: "login",
    });
    let keys = Keys::new(main_key, MAIN);
    let signature = crypto::sign(&keys.seed, &response);
    wire::encode(&Login {
        response: &response,
        signature: &signature,
    })
}

/// Reads the answer of `login/` or `signup/`: the token, and the account key opened with the
/// main key.
pub fn read_login(main_key: &[u8; KEY_SIZE], bytes: &[u8]) -> Result<Session, EtesyncError> {
    let out: LoginOut = wire::decode(bytes)?;
    let keys = Keys::new(main_key, MAIN);
    let content = keys
        .decrypt(&out.user.encrypted_content, &[])
        .map_err(|_| EtesyncError::crypto("the password does not open this account"))?;
    let account_key = content
        .get(..KEY_SIZE)
        .ok_or_else(|| EtesyncError::crypto("the account key is missing"))
        .and_then(sodium::key)?;
    Ok(Session {
        token: out.token,
        username: out.user.username,
        account_key,
    })
}

/// The body of `signup/` for a new account: a new account key and identity key pair, sealed
/// under the main key (made from the password and `salt`, [`SALT_SIZE`] random bytes).
pub fn signup_body(
    main_key: &[u8; KEY_SIZE],
    username: &str,
    email: &str,
    salt: &[u8],
    fill: Fill,
) -> Result<Vec<u8>, EtesyncError> {
    let keys = Keys::new(main_key, MAIN);
    let mut account_key = [0; KEY_SIZE];
    fill(&mut account_key);
    let mut identity = [0; KEY_SIZE];
    fill(&mut identity);
    let mut content = [account_key.as_slice(), identity.as_slice()].concat();
    let encrypted_content = keys.encrypt(&content, &[], fill);
    zeroize::Zeroize::zeroize(&mut content);
    let body = encrypted_content.map(|encrypted_content| {
        wire::encode(&Signup {
            user: User { username, email },
            salt,
            login_pubkey: &crypto::login_key(&keys.seed),
            pubkey: &crypto::identity_key(&identity),
            encrypted_content: &encrypted_content,
        })
    });
    zeroize::Zeroize::zeroize(&mut account_key);
    zeroize::Zeroize::zeroize(&mut identity);
    body
}

/// Reads an error body; `None` when it is not one.
pub fn read_refusal(bytes: &[u8]) -> Option<Refusal> {
    wire::decode(bytes).ok()
}

/// The keys of the account key.
pub(crate) fn account_keys(account_key: &[u8; KEY_SIZE]) -> Keys {
    Keys::new(account_key, ACCOUNT)
}
