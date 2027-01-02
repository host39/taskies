//! Sync while the app is closed (`docs/sync.md`, "Android Background Sync"): `SyncPage.kt` loads
//! the web app in a web view without a window and gets the app's files and commands from here.

use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use jni::EnvUnowned;
use jni::errors::{Result, ThrowRuntimeExAndDefault};
use jni::objects::{JByteArray, JClass, JString};
use jni::sys::jboolean;
use taskies_native::headless::Headless;
use taskies_native::{keys, tls};
use tauri::utils::assets::AssetKey;

static CONTEXT: LazyLock<tauri::Context> = LazyLock::new(crate::context);
static OPEN: Mutex<Option<Arc<Headless>>> = Mutex::new(None);

fn set(headless: Option<Arc<Headless>>) {
    *OPEN.lock().unwrap_or_else(PoisonError::into_inner) = headless;
}

/// `SyncNative.keys(context)`: opens the Android Keystore for encrypted accounts. Without it they
/// stay locked and the other accounts sync.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SyncNative_keys<'local>(
    mut env: jni_keyring::JNIEnv<'local>,
    _class: jni_keyring::objects::JClass<'local>,
    context: jni_keyring::objects::JObject<'local>,
) {
    let opened =
        android_native_keyring_store::AndroidContext::new(&mut env, &context).and_then(keys::open);
    if let Err(error) = opened {
        tracing::warn!(error = %error, "native.sync.keys.failed");
    }
}

/// Opens the store for signed-in sync or reads an existing workspace for offline reminders.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SyncNative_openStore<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    data: JString<'local>,
    reminders_only: jboolean,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> {
        let data = PathBuf::from(data.try_to_string(env)?);
        let opened = if reminders_only {
            Headless::read_only(&data)
        } else {
            tls::install();
            Headless::open(&data)
                .and_then(|headless| Ok(headless.has_accounts()?.then_some(headless)))
        };
        let answer = match opened {
            Ok(Some(headless)) => {
                set(Some(Arc::new(headless)));
                "ready".to_owned()
            }
            Ok(None) if reminders_only => "no-store".to_owned(),
            Ok(None) => "no-accounts".to_owned(),
            Err(error) => format!("failed {error}"),
        };
        env.new_string(answer)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `SyncNative.close()`: later commands fail.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SyncNative_close<'local>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    set(None);
}

/// `SyncNative.invoke(command, args)`: `+` and the answer as JSON, or `-` and why it failed.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SyncNative_invoke<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    command: JString<'local>,
    args: JString<'local>,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> {
        let command = command.try_to_string(env)?;
        let args = args.try_to_string(env)?;
        let headless = OPEN.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let answer = match headless.map(|headless| headless.invoke(&command, &args)) {
            Some(Ok(answer)) => format!("+{answer}"),
            Some(Err(error)) => format!("-{error}"),
            None => "-The background sync has ended.".to_owned(),
        };
        env.new_string(answer)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `SyncNative.asset(path)`: a file of the web app, or null.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SyncNative_asset<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    path: JString<'local>,
) -> JByteArray<'local> {
    env.with_env(|env| -> Result<_> {
        let key = AssetKey::from(path.try_to_string(env)?);
        match CONTEXT.assets().get(&key) {
            Some(bytes) => env.byte_array_from_slice(&bytes),
            None => Ok(JByteArray::null()),
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `SyncNative.policy()`: the Content Security Policy of the app's pages.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SyncNative_policy<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> {
        let policy = CONTEXT.config().app.security.csp.as_ref();
        env.new_string(policy.map(ToString::to_string).unwrap_or_default())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
