# Installed Android encrypted attachment preview

This check uses the published #348 Android background sync fixture on `e34c145` and reuses the installed WebView touch helper. The in-app text preview is already present on that revision. The case does not use Android's system file handoff.

Select **Run the installed Android encrypted attachment preview** in the Native workflow's manual inputs. The workflow runs the normal connected tests first and uses a fresh install for the preview test.

Use the Android 35 x86_64 Google APIs emulator and the debug build recipe from the existing Android device workflow. The upper-level Tauri build supplies the app assets and the Rust and WebAssembly bindings. From `apps/apk/gen/android`, run the following on that emulator.

```sh
./gradlew :app:connectedX86_64DebugAndroidTest -x :app:rustBuildX86_64Debug \
  '-Pandroid.testInstrumentationRunnerArguments.class=app.taskies.SyncWorkerTest#opensRemoteEncryptedAttachmentInTaskDetails' \
  -Pandroid.testInstrumentationRunnerArguments.taskiesEncryptedPreview=true
```

The instrumentation APK generates a disposable end-to-end encrypted account using the existing Taskies bindings. It installs the test key using the same native key storage as the background sync fixture. A loopback fixture serves authenticated sealed records and a sealed text attachment. The worker brings in attachment metadata from an empty store. Key repair may probe the sealed file before the preview opens. The app opens the synced task through its normal widget route, then a touchscreen tap opens the attachment. The test checks for an additional authenticated request, the exact read-only text, and no attachment blob, plaintext record, or staged handoff file before, during, or after the preview.

This check seeds the authenticated account and key. It exercises neither the account sign-in ceremony nor a live API deployment. It checks the two Taskies attachment persistence paths. It does not inspect the operating system's memory or WebView internals.
