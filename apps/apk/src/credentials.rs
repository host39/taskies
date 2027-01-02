//! Security keys and passkeys that unlock end-to-end encryption on Android (`docs/e2ee.md`,
//! "Where Keys Work"). The web view has no WebAuthn, so the ceremonies run through Credential
//! Manager in Kotlin (`gen/android`, `CredentialPlugin.kt`), which also protects displayed
//! recovery keys from capture; this plugin only registers that class, so `plugin:credentials|<command>` reaches it.

use tauri::Runtime;
use tauri::plugin::{Builder, TauriPlugin};

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("credentials")
        .setup(|_app, api| {
            api.register_android_plugin("app.taskies", "CredentialPlugin")?;
            Ok(())
        })
        .build()
}
