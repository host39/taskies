# Taskies Account Encryption

Taskies seals account records and files from the first sign-in. In **Who Can Open My Data**, **My Devices and the Server** is the default. The server can help signed-in devices open their account and can open the data for authorized work. **Only My Devices** requires a device that can open the vault with a recovery or unlock method you set up. Both settings use the same stored format.

Milestones link edits use this server access for authenticated requests. Changed tasks stay in the same encrypted format and sync to other devices. **Only My Devices** pauses these edits and leaves the linked data in place. [Connected Apps](./integrations.md#connect-milestones) explains how to set up a link.

This RSAuth update requires a fresh server database. Use the export workflow before replacing a development deployment, then connect a fresh Taskies profile to the new server. Existing encrypted list key rings use an earlier format. Taskies keeps unreadable state for recovery rather than silently discarding it. See [Data on the Server](server-data.md) for what the server stores and [Privacy](privacy.md) for data sent to linked services.

An administrator can set `AUTH_END_TO_END_BY_DEFAULT=true` to start new accounts with **Only My Devices**. On the first sync, open **End-to-End Encryption** in the account settings, save the recovery key, and confirm setup before syncing. The setting applies to new accounts.

## Key Vault

[RSAuth](https://github.com/atb00ker/rsauth/blob/aaa6c80082f223c59db29a8d1d11a91b7eb31aa9/docs/integration.md#14-encrypting-application-data) creates and manages the account vault and sharing key. The vault header records who can open the vault. Each client remembers the last verified vault state for that server and account. Before opening or writing data, it uses RSAuth to compare that memory, the header and the verified history of retired keys.

With server access enabled, a signed-in device can open through `/api/auth/vault/open` without a separate passphrase. A new device with an **Only My Devices** vault needs an unlock method established on an open device. The client pauses if it cannot verify that the vault belongs to the account it remembers. **Start Over** deletes the account’s synced data, including its server backups and lists it owns and shares with other people. Earlier data may still be available on a previously synced device or in an exported backup.

On Android, the app blocks screenshots, screen recordings and recent-app previews while a recovery key is displayed.

### Open From Another Device

For accounts with end-to-end encryption, sign in on both devices. On the new device, choose **Open From Another Device** in the account's encryption settings. On the unlocked device, choose **Approve Another Device** and scan the QR code or enter the transfer code. Confirm only a device you control. The server relays the encrypted approval. The displayed code stays on your devices and expires in four minutes. If you have no unlocked device, use your recovery key.

For device transfer, set `AUTH_PUBLIC_URL` to the origin both devices use. Each device needs its own full RSAuth session.

### Where a Device Keeps the Key

- Desktop and Android use the system secret store. If the store is unavailable, the device keeps the key in memory for the current run.
- Browsers use RSAuth's wrapped, session-bound storage for each account. Signing out or removing one account clears only its saved key, including when several accounts use the same server. The browser's content security policy restricts where application code can load from.
- Anyone who can use an unlocked browser or device can read data open on it. Protect its login and local storage.

### Security Keys

A hardware security key or a passkey unlocks the vault through the WebAuthn PRF extension (CTAP2 `hmac-secret` underneath; [rsauth ADR-012](https://github.com/atb00ker/rsauth/blob/main/docs/adr/012-vault-security-keys.md)). The key returns a 32-byte secret for the slot's salt, and the slot wraps the DEK under a key derived from it. `rsauth::vault::prf` builds every option and reads every credential (`securityKeyOptions`, `evaluationOptions`, `unlockOptions`, `readCreated`, `unlockSecurityKey` in `@taskies/wasm/crypto`); `apps/web/src/sync/webauthn.ts` only calls `navigator.credentials`.

- **Relying party id: the page's hostname** (`location.hostname`) where the page's own WebAuthn runs (browsers, the Windows app). A browser lets a page use only credentials of its own site, and vault keys are never verified by a server, so they need neither the server's `AUTH_WEBAUTHN_RP_ID` nor its sign-in settings. In the Android app it is **the server's hostname** (the account's URL), which Credential Manager checks against the server's [Digital Asset Links](#android-app). Each slot stores its `rpId`, sealed with the vault: a device offers only slots bound to its relying party id, and a server cannot move a slot to another one unnoticed. The same key used from two hostnames is two credentials and two slots. A page on an IP address cannot use keys (WebAuthn needs a domain name or `localhost`).
- **Adding** (unlocked, in Settings): a name, then two touches. The first makes a vault-only credential (user verification required, so a lost key needs its PIN or fingerprint too; the user handle is a hash of the vault's `kid`, never a sign-in passkey's), asking for PRF on a new random salt; a key without PRF is refused at once (`NoPrf`: "This key can't unlock encryption. Try another key or a passkey."). The second evaluates the salt again, and the slot is sent (`changeVault`, `PATCH /api/auth/vault`) only after that output opens it, since some authenticators give another output after creation. A platform that gives no output at creation wraps with the second touch's output.
- **Unlocking**: "Use security key" on the unlock screen, shown when the vault has a slot for this hostname. One touch of any such key opens its slot (`unlockOptions` names every credential with its own salt), with the same seal and rollback checks as a passphrase; the slot's last use is recorded.
- **Removing**: from the slot list.
- **The output never leaves the device.** The vault's routes take only the wrapped slot; no credential is sent anywhere (`withoutPrf` strips one if a later flow must post it), nothing logs one, and the DEK it opens is kept as after a passphrase unlock.
- **Where it is offered**: see [Where Keys Work](#where-keys-work). `taskies-mcp` does not use security key slots.

### Password Slot

For **Only My Devices**, a password-based account can use its verified sign-in password as one vault unlock method. Keep a separate recovery method. Resetting the sign-in password restores access to the account session and a separate unlock method restores access to the data. A password change on an open device can update the password slot alongside the change.

### Where Keys Work

`apps/web/src/sync/webauthn.ts` picks one way per device (`keyPath`): the page's own WebAuthn (`navigator.credentials`), the Android app's Credential Manager (`apps/web/src/sync/credentials.ts` and the app's `credentials` plugin), or none. Where there is none, Settings and the unlock screen say that this app cannot use security keys and point to a browser, the passphrase, or a recovery key, instead of showing a button that fails.

| Where | Web view | Keys | Why |
| --- | --- | --- | --- |
| Browsers | (the browser) | Yes, where WebAuthn and PRF are | Unless `PublicKeyCredential.getClientCapabilities()` reports no `extension:prf`; a browser that cannot tell is tried, and a key without PRF is refused then |
| Windows app | WebView2 | Yes, through the page's WebAuthn (needs a device test) | WebView2 has WebAuthn and Microsoft names it the way to FIDO2 in an embedded browser ([Microsoft Entra docs][ms-fido2]). Security keys carry PRF through Windows' WebAuthn API (`hmac-secret`); Windows Hello passkeys gained PRF with WebAuthn API version 8 ([webauthn.h][ms-webauthn-h]) on current Windows 11 builds. The relying party id is `tauri.localhost`, which every Tauri 2 app on Windows uses, and Chromium treats `*.localhost` as loopback, so it is not specific to Taskies. Slots are tied to this Windows user's key, not to the app: another local app or page on the same Windows account can request the same PRF with a touch or Windows Hello. They are apart from the browser's slots. The Add key dialog says so on Windows |
| Linux app | WebKitGTK | No | WebKitGTK ships no WebAuthn ([WebKit bug 205350][webkit-gtk]); work on it started upstream in 2026 and needs a desktop portal for Flatpak |
| macOS app | WKWebView | No | WKWebView, and Apple's native `ASAuthorization` passkey APIs (which have PRF since macOS 15), work only for relying parties listed as the app's associated domains (`webcredentials`), fixed in the signed app at build time ([Apple: Supporting passkeys][apple-passkeys]). A self-hosted server cannot be listed there |
| Android app | Android System WebView | Passkeys are expected to work, through Credential Manager; hardware keys need a device test | The web view has WebAuthn only through `WebSettingsCompat.setWebAuthenticationSupport` ([Android docs][android-webview]), which checks the page's own origin (`http://tauri.localhost`), which no server can vouch for. The app's `credentials` plugin runs the ceremony with `androidx.credentials` instead, for the server's hostname; Credential Manager passes the PRF extension to the passkey provider and returns its results ([androidx.credentials releases][android-credentials]). USB and NFC security keys, and `evalByCredential` through Credential Manager, are not confirmed: when a provider or key lacks them, the ceremony ends in a no-PRF error |

A native CTAP2 stack for the Linux and macOS apps (USB security keys without the web view) was not added. The Tauri WebAuthn plugin on crates.io ([tauri-plugin-webauthn][tauri-webauthn]) is at 0.1, little used, and documents no PRF; Mozilla's `authenticator` crate (the USB stack of Firefox on Linux) speaks CTAP2 with `hmac-secret`, but brings its own HID access, PIN prompts, and device permissions (udev rules, Flatpak) to build and maintain for one feature, and covers security keys only, not passkeys. The browser, the passphrase, and recovery keys cover those apps.

[ms-fido2]: https://learn.microsoft.com/en-us/entra/identity-platform/support-fido2-authentication
[ms-webauthn-h]: https://learn.microsoft.com/windows/win32/api/webauthn
[webkit-gtk]: https://bugs.webkit.org/show_bug.cgi?id=205350
[apple-passkeys]: https://developer.apple.com/documentation/authenticationservices/supporting-passkeys
[android-webview]: https://developer.android.com/identity/sign-in/credential-manager-webview
[android-credentials]: https://developer.android.com/jetpack/androidx/releases/credentials
[tauri-webauthn]: https://lib.rs/crates/tauri-plugin-webauthn

#### Android App

Credential Manager uses a relying party id only for apps that its site lists in its Digital Asset Links. The operator serves them from the account's host, the one people type into the app:

- `https://<host>/.well-known/assetlinks.json`, over HTTPS, without a redirect, as `application/json`. The API serves it once `ANDROID_CERT_FINGERPRINTS` is set ([env.md](./env.md#android-app)); when the API sits behind a path prefix, route `/.well-known/assetlinks.json` of the host to the API.
- It names the package (`app.taskies`, or `ANDROID_PACKAGE` for a rebuilt app) and the SHA-256 fingerprints of the certificates the APK is signed with (`keytool -list -v -keystore <keystore>`, or the Play Console's app signing key when the store signs it):

```json
[
  {
    "relation": ["delegate_permission/common.get_login_creds"],
    "target": {
      "namespace": "android_app",
      "package_name": "app.taskies",
      "sha256_cert_fingerprints": ["14:6D:E9:...:44:E5"]
    }
  }
]
```

- The check is Android's: Google Play services reads the file, so a server reachable only on a private network may fail it (to be confirmed on a device).
- The slots are those of the server's hostname, so when the web app is served from the same host as the API, a passkey added in the browser there also unlocks the Android app; with the web app on another host, the app adds keys of its own.
- Android 9 or later. On Android 13 and earlier Credential Manager runs through Google Play services (`credentials-play-services-auth`); the passkey provider the person picked (Google Password Manager or another) answers; hardware keys over USB or NFC need a device test, and a provider or key without PRF ends in a no-PRF error. The app asks only when the person taps, and the credential, with its PRF output, goes back to the web view only.

## What the Server Sees

Record IDs, versions, timestamps, key IDs, sizes, sharing membership and tombstones remain available for routing and access control. Task titles, notes, project and filter names, and attachment bytes are sealed. Shared lists carry encrypted member content and separately sealed owner fields. See [Data on the Server](server-data.md) for the field inventory.

## Server Rules

The API requires the account's vault and accepts a deletion or a sealed record with the appropriate account or list key ID. The device checks record contents when it opens them. Sync keeps sequence and conflict handling independent of the encrypted payload. The device generates a fresh key for each attachment and syncs its encrypted record before uploading the file. The device requires the key from that record to open the file. The storage size and checksum describe the sealed file. Account key rotation rewraps the record and keeps the file key unchanged.

An authorized server job can open data only while the account permits server access. The server and device use the same domain rules on opened data. This access policy also applies to work done by an app connector. A Milestones job can open a requested private list with its own key and seals edited tasks with that list's current key. Shared lists stay outside these jobs. Server-side Milestones link edits are tracked in [#347](https://github.com/host39/taskies/issues/347).

## Shared Lists

You can share an encrypted list without comparing codes. An invitation shows who sent it. Choose **Open Invitation** to accept their sharing key and see the list name. Choose **Join** to join the list, or **Decline** to turn it down.

A list uses an RSAuth group key from its first synced save. The first invitation reuses that key, so existing records stay sealed. The Inbox uses account encryption.

If the list you join and an accessible list came from the same original, Taskies offers to keep both or merge tasks into an editable list. When both lists have a version of a task, the newer edit wins. The merge keeps destination-only tasks and leaves the incoming list available.

With **Only My Devices**, open the list of people and choose **Not Compared** under a name to check the person's code. Ask them to read you their sharing code in person or on a call. Check every digit before marking it **Compared**. The other person can check your code in the same way. Until you compare, you cannot tell whether the server gave you someone else's key.

By default, when a key changes, sharing continues. A notice shows the person, the new code and what changed. A new key starts as **Not Compared**. An earlier key can confirm a new one when someone turns on end-to-end encryption, but the server could open their account before that switch. If they turn encryption off, their server can read what you share with them.

Turn on **Stop Sharing When a Key Changes** under **Enable End-to-End Encryption** to pause sharing with anyone whose key changes until you compare the new code. The setting applies to all your devices. It also protects lists you joined. It cannot take back data already delivered. See [RSAuth's guidance on changed keys](https://github.com/atb00ker/rsauth/blob/aaa6c80082f223c59db29a8d1d11a91b7eb31aa9/docs/integration.md#changed-keys) and [security limits](https://github.com/atb00ker/rsauth/blob/aaa6c80082f223c59db29a8d1d11a91b7eb31aa9/SECURITY.md#end-to-end-encryption).

Each device stores an encrypted RSAuth key ring with its synced records. An unlocked account can read matching cached list keys offline. Sync and sharing changes require a fresh round with the server. An owner can renew the keys of several lists in one request when removing a member from them.

When a device can open a list key, it sends an invitation or removal together with the corresponding RSAuth key change. The API saves both in one transaction. If the owner removes someone from a device that cannot open the key, the membership change still takes effect and an authorized device can replace the key on a later sync.

After a device completes a sync that began with the new list key, it keeps its current copy when a record arrives with a changed value under a replaced list key. The device can still read older records during its first complete sync with the new key and accept unchanged records on later syncs.

The MCP client and Copilot plugin read list key changes together in one paged RSAuth round. A hosted tool call discards the open key ring and records when it finishes. The grant keeps the checked list bindings and sharing revision, so the next call can verify the lists again before reading records.

### Verified List Copies and Approved Checkpoints

On a joined list, open the sharing dialog, expand **List Cache**, and choose **Save Verified Copy** while the list is synced. Taskies stores account-sealed evidence of the exact accepted encrypted record versions. **Repair Local Cache** can restore missing tasks and sections from those verified versions. It preserves current records, pending edits, and other lists. If the inventory is incomplete, differs from the verified copy, or belongs to a different restore history, Taskies leaves the cache as it was.

For an end-to-end encrypted shared list, the owner can **Prepare Approved Checkpoint** and give the text directly to a member. The member must have joined the list, opened its project on the receiving device and verified the owner's sharing code. The member selects **Use an Approved Checkpoint** and pastes the current copy received from the owner. RSAuth checks the approval against the current sharing keys. Taskies restores missing rows only after every requested row matches the approved inventory. The checkpoint contains sealed evidence and does not grant access or contain a backup of the task contents. The same encrypted versions must still be available from the server. An updated list may need a new checkpoint.

The inventory supports up to 1,000 records and 1 MiB of stored records and metadata per list. Use ordinary sync if access has changed, the list exceeds the limit, or it is no longer possible to verify a copy.

## Switching Rules

Changing **Who Can Open My Data** changes vault access, with key rotation when moving to **Only My Devices**. Sync uses sealed records in both directions. Keep a recovery method before closing server access. CalDAV, WebDAV and DAVx⁵ have their own storage and transport rules. Taskies requires server access in its Taskies accounts before it permits a plain calendar account to coexist on the same device.

### Replacing the Key

For **Only My Devices**, replace the data key after losing an unlocked device or exposing a passphrase. The account receives a new sharing key. An unlocked device can resume rewriting records after an interruption. The attachment files stay as they are. Add password and security-key unlock methods again as needed.

## Recovery and Loss

Back up the server's `AUTH_ENCRYPTION_KEY` separately from the database, and keep it available for a server restore. Losing it can make a server-openable account irrecoverable when no device or other unlock method still has access. For **Only My Devices**, store a recovery key safely. An unlocked device can export a backup before you reset an account. Starting over removes the old synced data and the server's old vault records. It cannot recover data from an old key that no one has.

## Server Backups

Backups of an encrypted account hold sealed records and file bytes. Restoring those contents requires access to the corresponding account vault. Protect database dumps, backup files and the vault key separately. Local backup exports have their own [password option](backup.md).

After a PostgreSQL restore changes the server's sync history, Taskies reads the full restored history. It sends previously confirmed records that are still on this device, belong to the account, and are absent from the restored database. Existing records and tombstones take precedence. Attachment files with verified local bytes can upload again when their records are recovered.

With end-to-end encryption enabled, confirm the restore and unlock the device again. Review the restored members of shared lists afterwards, since a backup can contain people removed later.
