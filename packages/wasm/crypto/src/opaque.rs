//! Bindings to rsauth's OPAQUE client (rsauth ADR-011, `docs/sync.md`): password sign-in and
//! sign-up without the password ever leaving the device. Each operation is two round trips, so
//! the client state lives in a class between them: `start` makes the first message, `finish`
//! takes the server's answer and makes the second. Messages cross as base64url without padding,
//! the encoding of the rsauth routes.
//!
//! Passwords come in as owned strings and are zeroed here when the call ends. Each finish also
//! returns OPAQUE's export key (rsauth ADR-016), the 64 bytes that unlock the vault's password
//! slot: it leaves WebAssembly once, as a `Uint8Array` the caller wipes after use, and its copy
//! here is zeroed when the call ends. Errors are thrown with
//! `name` set to `WrongPassword` (the password does not open the server's record, or there is no
//! such account), `WeakPassword` (a new password outside the server's policy), `Malformed` (the
//! server's message does not parse), or `Failed`.

use js_sys::{Error, Object, Reflect, Uint8Array};
use rsauth::base64url::{decode, encode};
use rsauth::bind_to_server;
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

/// What a finish returns: `{ message, exportKey }`, the message for the server (base64url) and
/// the export key as fresh bytes outside WebAssembly's memory.
fn finished(message: &[u8], export_key: &[u8]) -> Result<Object, JsValue> {
    let result = Object::new();
    Reflect::set(&result, &"message".into(), &encode(message).into())?;
    Reflect::set(
        &result,
        &"exportKey".into(),
        &Uint8Array::from(export_key).into(),
    )?;
    Ok(result)
}

/// A sign-in in progress: `request` goes to `POST /auth/opaque/login/start`, and `finish` turns
/// its `credentialResponse` into the `credentialFinalization` for the finish. Used once.
#[wasm_bindgen(js_name = OpaqueLogin)]
pub struct OpaqueLogin {
    state: Option<Login>,
    request: String,
}

impl std::fmt::Debug for OpaqueLogin {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OpaqueLogin")
            .finish_non_exhaustive()
    }
}

#[wasm_bindgen(js_class = OpaqueLogin)]
impl OpaqueLogin {
    #[wasm_bindgen(constructor)]
    pub fn start(password: String) -> Result<Self, JsValue> {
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

    /// `{ message, exportKey, serverProof }`: the credential finalization for the server's
    /// credential response, the export key of this sign-in, and the proof that it is for the
    /// server at the origin `server` (rsauth ADR-027). Throws `WrongPassword` when the password
    /// does not open the record.
    pub fn finish(
        &mut self,
        password: String,
        response: &str,
        server: &str,
    ) -> Result<JsValue, JsValue> {
        let password = Zeroizing::new(password);
        let state = self.state.take().ok_or_else(spent)?;
        let logged = state
            .finish(&password, &message(response)?)
            .map_err(thrown)?;
        let session_key = Zeroizing::new(encode(&logged.session_key));
        let proof =
            bind_to_server(server, &session_key).map_err(|_| thrown(ClientError::Malformed))?;
        let result = finished(&logged.finalization, &logged.export_key)?;
        Reflect::set(&result, &"serverProof".into(), &proof.into())?;
        Ok(result.into())
    }
}

/// A sign-up in progress: `request` goes to `POST /auth/opaque/register/start`, and `finish`
/// turns its `registrationResponse` into the `registrationRecord` for the finish. Used once.
#[wasm_bindgen(js_name = OpaqueRegistration)]
pub struct OpaqueRegistration {
    state: Option<Registration>,
    request: String,
}

impl std::fmt::Debug for OpaqueRegistration {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OpaqueRegistration")
            .finish_non_exhaustive()
    }
}

#[wasm_bindgen(js_class = OpaqueRegistration)]
impl OpaqueRegistration {
    #[wasm_bindgen(constructor)]
    pub fn start(password: String, min_length: u32) -> Result<Self, JsValue> {
        let password = Zeroizing::new(password);
        Self::from_start(Registration::start(&password, min_length))
    }

    pub fn again(password: String) -> Result<Self, JsValue> {
        let password = Zeroizing::new(password);
        Self::from_start(Registration::again(&password))
    }

    fn from_start(started: Result<(Registration, Vec<u8>), ClientError>) -> Result<Self, JsValue> {
        let (state, request) = started.map_err(thrown)?;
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

    /// `{ message, exportKey }`: the registration record for the server's registration
    /// response, and the export key of the new password.
    pub fn finish(&mut self, password: String, response: &str) -> Result<JsValue, JsValue> {
        let password = Zeroizing::new(password);
        let state = self.state.take().ok_or_else(spent)?;
        let registered = state
            .finish(&password, &message(response)?)
            .map_err(thrown)?;
        Ok(finished(&registered.upload, &registered.export_key)?.into())
    }
}
