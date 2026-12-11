//! Bindings to rsauth's OPAQUE client (rsauth ADR-011, `docs/sync.md`): password sign-in and
//! sign-up without the password ever leaving the device. Each operation is two round trips, so
//! the client state lives in a class between them: `start` makes the first message, `finish`
//! takes the server's answer and makes the second. Messages cross as base64url without padding,
//! the encoding of the rsauth routes.
//!
//! Passwords come in as owned strings and are zeroed here when the call ends; the export key the
//! client derives is dropped (and zeroed) without leaving WebAssembly. Errors are thrown with
//! `name` set to `WrongPassword` (the password does not open the server's record, or there is no
//! such account), `WeakPassword` (a new password outside 12 to 256 bytes), `Malformed` (the
//! server's message does not parse), or `Failed`.

use js_sys::Error;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::{ClientError, Login, Registration};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};
use zeroize::Zeroizing;

fn thrown(error: ClientError) -> JsValue {
    let (name, message) = match &error {
        ClientError::Rejected => ("WrongPassword", "Wrong username or password.".to_owned()),
        ClientError::Password(_) => ("WeakPassword", error.to_string()),
        ClientError::Malformed => ("Malformed", error.to_string()),
        _ => ("Failed", error.to_string()),
    };
    let thrown = Error::new(&message);
    thrown.set_name(name);
    thrown.into()
}

fn spent() -> JsValue {
    thrown(ClientError::Failed)
}

fn message(response: &str) -> Result<Vec<u8>, JsValue> {
    decode(response).ok_or_else(|| thrown(ClientError::Malformed))
}

/// A sign-in in progress: `request` goes to `POST /auth/opaque/login/start`, and `finish` turns
/// its `credentialResponse` into the `credentialFinalization` for the finish. Used once.
#[wasm_bindgen(js_name = OpaqueLogin)]
pub struct OpaqueLogin {
    state: Option<Login>,
    request: String,
}

#[wasm_bindgen(js_class = OpaqueLogin)]
impl OpaqueLogin {
    #[wasm_bindgen(constructor)]
    pub fn start(password: String) -> Result<OpaqueLogin, JsValue> {
        let password = Zeroizing::new(password);
        let (state, request) = Login::start(&password).map_err(thrown)?;
        Ok(Self {
            state: Some(state),
            request: encode(&request),
        })
    }

    /// The credential request (`credentialRequest`).
    #[wasm_bindgen(getter)]
    pub fn request(&self) -> String {
        self.request.clone()
    }

    /// The credential finalization for the server's credential response; throws
    /// `WrongPassword` when the password does not open the record.
    pub fn finish(&mut self, password: String, response: &str) -> Result<String, JsValue> {
        let password = Zeroizing::new(password);
        let state = self.state.take().ok_or_else(spent)?;
        let logged = state
            .finish(&password, &message(response)?)
            .map_err(thrown)?;
        Ok(encode(&logged.finalization))
    }
}

/// A sign-up in progress: `request` goes to `POST /auth/opaque/register/start`, and `finish`
/// turns its `registrationResponse` into the `registrationRecord` for the finish. Used once.
#[wasm_bindgen(js_name = OpaqueRegistration)]
pub struct OpaqueRegistration {
    state: Option<Registration>,
    request: String,
}

#[wasm_bindgen(js_class = OpaqueRegistration)]
impl OpaqueRegistration {
    /// Throws `WeakPassword` for a password outside 12 to 256 bytes.
    #[wasm_bindgen(constructor)]
    pub fn start(password: String) -> Result<OpaqueRegistration, JsValue> {
        let password = Zeroizing::new(password);
        let (state, request) = Registration::start(&password).map_err(thrown)?;
        Ok(Self {
            state: Some(state),
            request: encode(&request),
        })
    }

    /// The registration request (`registrationRequest`).
    #[wasm_bindgen(getter)]
    pub fn request(&self) -> String {
        self.request.clone()
    }

    /// The registration record for the server's registration response.
    pub fn finish(&mut self, password: String, response: &str) -> Result<String, JsValue> {
        let password = Zeroizing::new(password);
        let state = self.state.take().ok_or_else(spent)?;
        let registered = state
            .finish(&password, &message(response)?)
            .map_err(thrown)?;
        Ok(encode(&registered.upload))
    }
}
