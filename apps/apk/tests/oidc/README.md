# Installed Android OIDC callbacks

Enable `installed_android_oidc` in the [native workflow](../../../../.github/workflows/native.yml) on a reviewed branch. The opt-in job uses the matching x86-64 debug and instrumentation APKs from that run, a fresh Android 35 Google APIs emulator and the emulator's default browser. It requires a browser that can open external applications. The job requires the browser and verifies that the installed APK routes sign-in links only to Taskies’ main activity.

The debug build already allows local HTTP. The runner uses `adb reverse` for two disposable Taskies APIs on ports 16580 and 16582 and two Dex issuers on 16581 and 16583. The issuers share the [Linux test's](../../../dca/tests/installed/README.md#openid-connect) fictional test identity. Each public client has one registered redirect URI at its own API's `/api/oidc/app` page. The provider requires PKCE with S256.

The test opens the app through its launcher at phone width. It uses Browse and More Options to open Accounts and Sync, then checks each provider address before signing in. The browser follows the provider redirect and opens the app's `app.taskies:/oidc` link, with a tap on **Open Taskies** when required. The test checks the account's identity and server, signs out of the first account, and signs back in. It creates a project in each account and verifies that the project ID appears only in its own server's database.

The host captures the test result privately and removes the emulator, fixture servers and databases on exit. The runner doesn't upload authentication logs. This checks a warm Android app callback using Dex. [Installed Authelia](../../../api/tests/authelia/README.md) still requires trusted HTTPS endpoints.
