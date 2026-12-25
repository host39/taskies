# End-to-End Encryption

Optional end-to-end encryption (E2EE) for Taskies API accounts (issue #5, roadmap A4). With E2EE on, the web, desktop and mobile apps encrypt every record and attachment file before it leaves the device, and the Taskies server stores ciphertext it cannot read. The keys, the formats and the rules of what a device may trust are rsauth's, shared by every app of the family ([rsauth ADR-007](https://github.com/atb00ker/rsauth/blob/main/docs/adr/007-e2ee-vault.md) and [ADR-023](https://github.com/atb00ker/rsauth/blob/main/docs/adr/023-shared-record-encryption.md), and [ADR-024](https://github.com/atb00ker/rsauth/blob/main/docs/adr/024-sharing-between-encrypted-accounts.md) for sharing); Taskies writes no cryptography of its own. This page says how Taskies uses them.

[Optional app links](integrations.md) require a plaintext Taskies account. Disconnect them before enabling encryption.

## Scope

- E2EE is per **Taskies account** and only for Taskies accounts. The app prevents connecting plaintext CalDAV, WebDAV and DAVx⁵ accounts while Taskies E2EE is enabled (see [Switching Rules](#switching-rules)). EteSync accounts encrypt on their own and are not affected.
- Data on the device stays plaintext: search, filters, the calendar, boards and reminders work as before. Protecting the device (disk encryption, screen lock) is the operating system's job.
- Encrypted accounts [share lists](#shared-lists) with other encrypted accounts. Everybody in a list has encryption on, or nobody has: turning it on or off stops sharing the account's lists and leaves the lists of others. The app says so before.
- Local backups are exports and stay plaintext unless the user sets a backup password, which encrypts the whole archive with age ([backup.md](./backup.md)). For older backups kept by the server, see [Server Backups](#server-backups).
- The server never needs to read a record to answer a request: the client holds all of an account's data and runs search, filters and paging on it ([sync.md](./sync.md#the-client-holds-the-data)), so an encrypted account uses the same endpoints and the same client code path as a plaintext one.
- The API serves no MCP tools. `taskies-mcp` serves AI clients for E2EE accounts on both transports: over stdio on the user's device, and over HTTP on a separate MCP server whose sign-in page unlocks the vault with the sign-in password's [password slot](#password-slot) (or the passphrase or a recovery key) and keeps the DEK in memory while connected ([mcp.md](./mcp.md#sign-in)). Either way the API server sees ciphertext only, but the HTTP MCP server's operator can read the tasks of everyone connected there ([mcp.md](./mcp.md#trust)). The [plugin for Copilot](./copilot.md#who-can-read-what) opens the records on the user's device.

## Threat Model

| Attacker | Protected | Not protected |
| --- | --- | --- |
| Someone who reads the server's encrypted records, files or [server backups](#server-backups) (an operator, a breach, a subpoena) | The content of every record: titles, notes, project and label names, dates, recurrence, settings, time entries, attachment names, types and bytes | The [metadata](#what-the-server-sees) below. An offline guessing attack on the encryption passphrase, slowed down by Argon2id |
| A server that changes what it stores or sends (a compromised or malicious server) | Records cannot be read, changed, or swapped between records or accounts without the device noticing (authenticated encryption bound to kind, id and key id). The vault cannot be rolled back or changed without the key (its seal, its epoch and the sealed record of each key that ended). A device that holds the key never starts pushing plaintext on the server's word: it asks the person first | Serving a vault of another key: devices that hold the key stop, others lock (a denial of service, not a leak). Deleting records, hiding records, serving an older version of a record (rollback), or adding an unencrypted one ([Limits](#limits)). A brand-new device trusts the first vault it sees ([Limits](#limits)) |
| Someone on the network | Everything, through HTTPS; E2EE adds nothing here | |
| Someone with the unlocked device, or malware on it | Nothing while it is unlocked. A switched-off device keeps the key only in the system's secret store ([Where a Device Keeps the Key](#where-a-device-keeps-the-key)) | |

The sign-in password and the encryption passphrase are separate. Password sign-in is OPAQUE, so the server never sees the sign-in password either; it never sees the encryption passphrase, the data key, the recovery key, or the export key of a [password slot](#password-slot).

## What the Server Sees

For every record: `kind`, `id`, `seq`, `updatedAt`, whether it is deleted, and the size of its ciphertext (padded, see [Records](#records)). For attachment files: the size of the encrypted file, which gives away the exact size of the file. Ids are random on the devices that make them, but a few are fixed (`inbox`, `settings`, the `today` view), and a CalDAV-made label id contains its name (`caldav-<name>`), which then stays visible. The server also sees when the user syncs, from where, and how many records of each kind exist. For a [shared list](#shared-lists) it also sees the list each record belongs to, who is in it and with which role.

For a pending invitation, the server also keeps the username or email address the owner entered. Acceptance clears that text and keeps the membership. On the first successful encrypted sync, Taskies discards the readable Milestones deletion proofs (`paired_deletion`) for that account. The deletion itself still syncs to other devices. Complete pending Milestones deletion retries before switching on encryption.

## Key Hierarchy

| Key | What it is | Where it lives |
| --- | --- | --- |
| Data key (DEK) | 256 random bits, one per Taskies account, with a random key id (`kid`, 128 bits) | Wrapped once per slot in the account's [key vault](#key-vault); plaintext only on unlocked devices ([Where a Device Keeps the Key](#where-a-device-keeps-the-key)) |
| Passphrase key | Argon2id of the encryption passphrase (Unicode NFC, UTF-8) with a random 128-bit salt | Never stored; derived on unlock |
| Recovery key | 256 random bits shown once to the user | Only with the user (printed or in a password manager) |
| Password slot key | HKDF-SHA256 of the OPAQUE export key of the sign-in password with the slot's random salt ([Password Slot](#password-slot)) | Never stored; derived at sign-in |

The DEK is wrapped (encrypted) with XChaCha20-Poly1305 under the passphrase key and, separately, under the recovery key. Changing the passphrase rewraps the DEK and keeps the data as it is. Records and files are encrypted with keys derived from the DEK, one per purpose and, for files, one per file, so a ciphertext made for one purpose never opens as another.

### Argon2id Parameters

Passphrase slots use rsauth's Argon2id defaults: **m = 64 MiB (65536 KiB), t = 10, p = 1**, 32-byte output. That is well above OWASP's minimum configurations for Argon2id (19 MiB with t = 2, or 46 MiB with t = 1) and uses the memory of RFC 9106's second recommended option; p is 1 because WebAssembly in the browser has one thread. The release WebAssembly build takes about 0.6 s per unlock in V8 on a current x86 machine, so roughly 1 s in a laptop browser and 2 to 3 s on a phone; t is what was raised to get there, as 64 MiB is as much memory as phones handle well. The parameters are stored with the slot, so they can grow later; rsauth's client refuses parameters outside its bounds, so a server cannot make a device hang or run out of memory with huge values.

The stretch runs in a Web Worker of its own (`apps/web/src/sync/passphrase`), never on the page's thread: unlocking with the passphrase (`unlockPassphrase`), turning encryption on (`createVault`), and a change that sets a new passphrase (`changeVault` with `passphrase`, also after a recovery). The page stays responsive and shows a spinner on the button while it runs, in the browser and in every Tauri web view. Each call starts a worker, sends it the passphrase (and for a change, the DEK), and terminates it with the answer, so the passphrase, the DEK, and the 64 MiB of Argon2 memory leave with the worker's heap, and the page's WebAssembly memory, which never shrinks, does not grow by that much. The DEK reaches the page as the base64url string it is kept as anyway; it is never logged. Changes without a passphrase (recovery keys, security keys, removals) take no stretching and run on the page.

The passphrase must have at least 12 characters. It protects the DEK against offline guessing by anyone who has the server's data, so the settings page asks for a long one and suggests a password manager.

### Recovery Key

rsauth's recovery key: 32 random bytes plus a 2-byte checksum (the first two bytes of SHA-256 of the key), written in Crockford base32 (no `I`, `L`, `O`, `U`) as 11 groups of 5 characters, for example `7XQ4M-2B9KD-...`. Typing is forgiving: case, spaces and dashes do not matter, and `I`, `L` read as `1` and `O` as `0`. A wrong checksum is reported as a typo before any decryption is tried.

## Key Vault

The keys live in the account's key vault in rsauth (`/api/auth/vault`, [rsauth ADR-007](https://github.com/atb00ker/rsauth/blob/main/docs/adr/007-e2ee-vault.md)), through rsauth's client library (`rsauth::vault`, bound in `@taskies/wasm/crypto`). The vault holds the DEK wrapped once per **slot**, and any one slot unlocks: one passphrase, any number of recovery keys (up to 10), up to 10 security keys or passkeys (see [Security Keys](#security-keys)), and one sign-in password (see [Password Slot](#password-slot)). It also holds a seal (an HMAC with the DEK over the whole vault), an `epoch` that grows with every change, and a verifier of a proof of key possession that the server checks before it accepts any change, rotation or removal, so a stolen session alone cannot change or turn off the vault. For every key that ended, by a replacement or by turning encryption off, it keeps a **retired** entry (`GET /api/auth/vault/retired`): the key's `kid`, the epoch it ended at, a seal made with that key, and, when another key replaced it, the old key wrapped under the new one.

### Vault Client Rules

- At the start of every run the Taskies adapter reads `GET /api/auth/vault` (404: none) and, when the answer is not the vault it knows, the retired keys. rsauth's `standing` turns that into one of three answers: **off** (records are plaintext), **locked** (this device needs the key; it sends and stores nothing) or **unlocked**. Anything else stops sync for the account.
- **Epochs never go back for the account.** rsauth starts every new vault above the account's last one, across keys. The device keeps in the account's `state` the lowest epoch it may still see (`vaultEpoch`), raised only by a key that checked it: by the vault's seal, by the seal of the entry that ended the held key, or by the device's own change, replacement or end of the vault, which raises it at once whatever the server does. A vault below it, or whose seal does not verify, stops sync with the forged-keys error.
- **Trust after a vault.** A device that holds a key takes a vault of another key only with the retired entry of its own key, sealed by that key. It takes "no vault" only while the person is [turning encryption off](#turning-off) on this device. In every other case sync stops, the device keeps its key, and Settings asks "Encryption Changed Elsewhere?" once. That holds with the retired entry too: a server can keep one from an end that it refused. Confirming writes back in plaintext what the key still opens, forgets the key and starts over as a new device.
- **Changing the passphrase**, **a new recovery key**, **a new security key**, **removing a slot**: `changeVault` and `PATCH /api/auth/vault`. The last recovery key cannot be removed, only replaced. A conflict (`VAULT_CONFLICT`, another device changed the vault) reads the vault again and asks the user to retry.
- **Recovery**: "Use recovery key" opens a recovery slot and then sets a new passphrase.
- The settings page lists every slot with its label, kind and last use, and offers "Make a new recovery key", "Add security key" (where the browser can), "Change passphrase" (or "Add passphrase" when the vault has none), and removing any slot while a recovery key remains. These rewrap the same DEK, so no record is encrypted again. Without a passphrase slot, the unlock screen offers a security key or the recovery key (which sets a new passphrase).

### Where a Device Keeps the Key

| Where | After unlock |
| --- | --- |
| Linux app | The Secret Service (GNOME Keyring, KWallet), service `app.taskies` |
| macOS and Windows apps | The keychain and the Credential Manager |
| Android app | A file of the app, encrypted with a key of the Android Keystore that never leaves it. The app's data is left out of cloud backups |
| Browser | Memory only, so a reload asks again. "Stay Unlocked in This Browser" in Settings keeps it in IndexedDB, where anyone who can read the browser's profile can read it |

There is no fallback to a file. When the secret store is missing or stays locked, the app keeps the key in memory, says "Unlock at every start" in Settings, and asks for the passphrase at the next start. Signing out and removing the account remove the key everywhere on the device. The commands are `key_load`, `key_save` and `key_remove` (`packages/native/src/keys.rs`).

### Security Keys

A hardware security key or a passkey unlocks the vault through the WebAuthn PRF extension (CTAP2 `hmac-secret` underneath; [rsauth ADR-012](https://github.com/atb00ker/rsauth/blob/main/docs/adr/012-vault-security-keys.md)). The key returns a 32-byte secret for the slot's salt, and the slot wraps the DEK under a key derived from it. `rsauth::vault::prf` builds every option and reads every credential (`securityKeyOptions`, `evaluationOptions`, `unlockOptions`, `readCreated`, `unlockSecurityKey` in `@taskies/wasm/crypto`); `apps/web/src/sync/webauthn.ts` only calls `navigator.credentials`.

- **Relying party id: the page's hostname** (`location.hostname`) where the page's own WebAuthn runs (browsers, the Windows app). A browser lets a page use only credentials of its own site, and vault keys are never verified by a server, so they need neither the server's `AUTH_WEBAUTHN_RP_ID` nor its sign-in settings. In the Android app it is **the server's hostname** (the account's URL), which Credential Manager checks against the server's [Digital Asset Links](#android-app). Each slot stores its `rpId`, sealed with the vault: a device offers only slots bound to its relying party id, and a server cannot move a slot to another one unnoticed. The same key used from two hostnames is two credentials and two slots. A page on an IP address cannot use keys (WebAuthn needs a domain name or `localhost`).
- **Adding** (unlocked, in Settings): a name, then two touches. The first makes a vault-only credential (user verification required, so a lost key needs its PIN or fingerprint too; the user handle is a hash of the vault's `kid`, never a sign-in passkey's), asking for PRF on a new random salt; a key without PRF is refused at once (`NoPrf`: "This key can't unlock encryption. Try another key or a passkey."). The second evaluates the salt again, and the slot is sent (`changeVault`, `PATCH /api/auth/vault`) only after that output opens it, since some authenticators give another output after creation. A platform that gives no output at creation wraps with the second touch's output.
- **Unlocking**: "Use security key" on the unlock screen, shown when the vault has a slot for this hostname. One touch of any such key opens its slot (`unlockOptions` names every credential with its own salt), with the same seal and rollback checks as a passphrase; the slot's last use is recorded.
- **Removing**: from the slot list.
- **The output never leaves the device.** The vault's routes take only the wrapped slot; no credential is sent anywhere (`withoutPrf` strips one if a later flow must post it), nothing logs one, and the DEK it opens is kept as after a passphrase unlock.
- **Where it is offered**: see [Where Keys Work](#where-keys-work). `taskies-mcp` does not use security key slots.

### Password Slot

The sign-in password unlocks too, with no passphrase prompt ([rsauth ADR-016](https://github.com/atb00ker/rsauth/blob/main/docs/adr/016-vault-password-slots.md)). Every OPAQUE sign-in, sign-up, password change, and enrollment gives the client a 64-byte **export key** that the server never sees and cannot compute, the same for every sign-in with one registration of the password. A `password` slot wraps the DEK under `HKDF-SHA256(export_key, salt, "rsauth/vault/kek/password/v1")` with a random 32-byte salt, sealed with the vault like the other slots (`unlockPassword`, `wrapPassword` in `@taskies/wasm/crypto`). It needs password sign-in and the vault on the server.

- **The export key stays in memory.** The OPAQUE worker hands it to the page with the finish (the buffer is transferred, so the worker keeps no copy); the engine uses it once and zeroes the array (`fill(0)`), and the WebAssembly calls zero the array they get and their own copy. It is never sent, logged, or stored. JavaScript cannot wipe every copy a garbage collector may have made, which rsauth ADR-016 accepts.
- **Adding** (unlocked, Settings, "Unlock with my password"): the person types the sign-in password; the app signs in once more over OPAQUE for the export key (and signs that session out again, or leaves a second step it asks for to expire), then adds the slot with `PATCH /api/auth/vault`.
- **Never alone.** A vault of password slots only is refused by the client and the server ("A password slot cannot be the only slot"): an administrator's enrollment or a recovery by email gives a new password whose export key cannot open the slot, so a lone password slot would let anyone who reads the person's mailbox destroy the data. The recovery key, which always stays, covers this. Settings explains it when adding the slot.
- **Unlocking at sign-in**: after a password sign-in (and its second step, if any), when the device lacks the DEK and the vault has a password slot that the server does not mark `stale`, the export key opens it and the device syncs, with no further prompt. A device that holds the DEK does nothing. The unlock screen also offers "Use my sign-in password" for a device signed in another way.
- **Password change** (Settings, "Change password"): right after `POST /api/auth/opaque/password/finish`, the engine wraps the slot again with the new password's export key (`rewrapPassword`: same slot id and label, a fresh salt, a `PATCH` with the proof). A locked device cannot: the slot turns stale and Settings says so. If the rewrap fails (offline, a conflict), the slot is stale too.
- **Rekey** (a rotation of the server's OPAQUE setup, rsauth ADR-017): a sign-in under the previous setup gives the same export key as before, and its rekey registers the same password under the current setup, which gives a new one; the server then marks the slot stale. Right after the rekey, the engine opens the slot with the sign-in's export key (unlocking a locked device), wraps it again in place with the rekey's (`rekeyPassword`: same slot id and label, a fresh salt, a `PATCH` with the proof), and zeroes both keys. If the rewrap fails, it is logged (`web.e2ee.password-rekey.failed`) and the slot reads stale, to be replaced after unlocking another way.
- **Stale.** The server marks a password slot `stale` when the account's password registration changed since the slot was made (a change without the rewrap, a recovery reset, an administrator's enrollment, a rekey without the rewrap, a new `AUTH_OPAQUE_SETUP` without `AUTH_OPAQUE_SETUP_PREVIOUS`). The flag is not sealed, so the unwrap decides: a slot that does not open with a current export key fails with `StalePassword`. Either way the device stays locked, the unlock screen and Settings say "Your sign-in password no longer unlocks encryption", and after unlocking another way Settings offers "Replace password unlock" (the same steps as adding). After a recovery reset the sign-in screen warns that the password unlock no longer works.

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

## Formats

Both are rsauth's ([ADR-023](https://github.com/atb00ker/rsauth/blob/main/docs/adr/023-shared-record-encryption.md)). `packages/crypto` only names what belongs to Taskies: the labels, and which JSON claims to be an envelope.

### Records

While encryption is on, the `data` of every record is an envelope and nothing else:

```json
{ "kid": "3q2-7wAAAAAAAAAAAAAAAA", "sealed": "..." }
```

- `sealed` holds an algorithm id, a random 24-byte nonce and the XChaCha20-Poly1305 ciphertext of the record's JSON, padded so the size reveals less. The label `taskies/record/v1`, the `kid`, the `kind` and the `id` are authenticated with it, so a ciphertext moved to another record, kind or key fails to open.
- `id`, `kind`, `seq`, `updatedAt` and deletions (`data: null`) stay plaintext: sync needs them.
- An envelope is at most 256 KiB like any record, which leaves about 190 KiB for the record's JSON.

### Attachments

The file goes up as `RSF1`: a 36-byte header, then chunks of 64 KiB with 16 bytes of authentication each, bound to the label `taskies/file/v1`, the `kid` and the attachment id. Chunks cannot be reordered, dropped or cut off unnoticed. The app reads, encrypts and writes one chunk at a time.

The record inside the envelope keeps the real name, type, size and SHA-256. An encrypted file is always larger than the original, so a file on the server whose size is the record's is not encrypted (yet): the device accepts it only when its SHA-256 matches, and writes it back encrypted.

Where a whole file (at most 25 MiB) still passes through memory: picking one and taking its SHA-256, and in the Tauri apps the HTTP plugin and the commands of the local store.

## Shared Lists

Every encrypted account has a **sharing key** of its own, made at its first unlocked sync and stored on the server encrypted under the account's key. A shared list has an rsauth **group** with a key of its own, which the owner's device encrypts for each member's sharing key. So several people can decrypt the same records, and nobody gets anybody's account key. The groups, their signed member lists and the codes are rsauth's; who may do what stays Taskies' ([sync.md](./sync.md#shared-lists)).

A record of such a list has another form:

```json
{
  "list": "<project id>",
  "group": "<group id>",
  "shared": { "kid": "...", "sealed": "..." },
  "own": { "kid": "...", "sealed": "..." }
}
```

- `shared` is what members see, under the group's key (label `taskies/shared/v1`). `own` holds the owner's private fields (labels, reminders, app links, the list's place), under the owner's account key (label `taskies/own/v1`). The server leaves `own` out for members, and keeps the stored one when a member changes the record.
- The project's `own` names its group. The owner's devices take a list's group only from there, so the server cannot pick one.
- A device keeps the group of a list somebody else shares for as long as it has the list. When the server names another one, the device refuses it and says so. If the owner really started the list again, the member leaves it and joins again.
- The device remembers the revision of the sharing key it saw last. A server that has an older one, or none, does not get a new one, which would forget whose keys the person accepted. Only the end of encryption ends that. The device opens the sharing key with the account's current key alone, never with a replaced one.
- The server reads `list` and `group` to route the record and to check the key. The device refuses a record whose content names another list than `list`, one that is encrypted for another group than its list's (anybody in that group could have written it), and any record of somebody else's list that is not encrypted.

**Sharing a list:**

1. The first invitation makes the group and writes the list's records back in this form.
2. The owner sees the invited person's code (six groups of five digits, also in that person's Settings) and compares it with them. "Share" accepts the key, with a note whether the codes were compared, and gives the person the group's key. Until then their invitation shows no name and cannot be accepted.
3. The invited person checks the owner's code the same way, once per person. Then the invitation shows the list's name, and they can join, which accepts the group's key first. An invitation whose sender does not manage the list's group is refused.

**After that:**

- **Coming back.** Somebody who left a list, or turned encryption off since, gets its key again only after they choose "Allow" in the new invitation. Then the owner checks the code again.
- **Leaving and removing.** The owner's next sync replaces the group's key. What the person had stays readable to them; what changes later does not. Records under the earlier key stay as they are until they change.
- **A replaced account key** brings a new sharing key, in the same request. When a member replaced theirs, the owner is warned and checks the code again before the member gets the group's next key. When the owner did, the group's old key signs the new one, so members read on. After a theft everybody should compare codes again: whoever has the old key can still speak for the account until the others accepted the new one.
- **A key that cannot be used** (the server withholds or changes something) leaves out that list only, with a warning. Its changes wait in the outbox, and everything else syncs.

| `code` | When |
| --- | --- |
| `LIST_NOT_ENCRYPTED` | An encrypted account invites somebody to a list that has no group yet |
| `MEMBER_NOT_ENCRYPTED`, `MEMBER_ENCRYPTED` | The other person does not have encryption on, or has it on while the owner does not |
| `KEY_NOT_ACCEPTED` | Somebody joins an encrypted list before they accepted its group |
| `ENCRYPTION_KEY_REPLACED` | The record names another group than its list's, an earlier key of it, or a group the account is not in |

## Server Rules

- The account's key vault decides what is accepted. The API reads it (`kid` only, `Vaults`) before each sync request's transaction and asks rsauth's `admit`. A refused change comes back in `rejected` with reason `invalid`, a message and a `code`:

| `code` | When |
| --- | --- |
| `ENCRYPTION_REQUIRED` | The account has a vault and the record is plaintext |
| `ENCRYPTION_KEY_REPLACED` | The envelope is of another key than the vault's |
| `ENCRYPTION_OFF` | The account has no vault and the record is an envelope |

- `POST /api/v1/sync/plaintext` is the same request for a device that is [turning encryption off](#turning-off): it takes plaintext while the vault still exists, and no envelopes.
- Deletions are always accepted.
- Data with a `sealed` field must be a well-formed envelope with no other field; the server skips the domain checks for it.
- An upload for an encrypted record must start like an encrypted file and be at most 25 MiB plus what encryption adds. The server does not know the file's real size, so the quota counts the encrypted one. Downloads of such files go out as `application/octet-stream` named after the attachment id.

## Client Rules

- The adapter keeps in the account's `state`: `cursor`; `vault`, the vault's `kid`; `vaultEpoch`; `form`, the `kid` under which this device found every record and file; `leaving` while this device turns encryption off.
- Push: while unlocked, every outgoing record is encrypted with the vault's key. A **locked** device pushes nothing, stores nothing and shows "Locked: enter your encryption passphrase". It never pushes plaintext.
- Pull: records are decrypted before they reach the store, with the vault's key or, until everything was found under it, one it replaced (opened from the retired entries).
- **Writing back.** A record or file in another form than the current one (plaintext, or under a replaced key) is stored and then written back in the current form, by whichever unlocked device finds it while it reads everything. It keeps its `updatedAt` and goes out on the `seq` it was read at, so an edit made meanwhile on another device wins.
- **Refusing the rest.** Once `form` is the vault's `kid`, nothing honest is left in another form. The device then refuses plaintext and records of a replaced key, with a warning, so neither the server nor the finder of a lost device can add any. It reads the account from the start after the person confirmed that encryption was turned off elsewhere, and after the person restored a server backup.
- **Whose list it is.** A list with a record under the account's own key is the account's own. When the server says that it belongs to somebody else, the device ignores that, because it would encrypt the list for their group.
- **Reading everything.** While `form` is not the vault's `kid`, a run reads the account from the start and looks at every file, so it finds all that is left. `form` is set only when nothing was. That is why any device can finish what another began, and an interruption needs no record of its progress.
- A record of a key the device does not know makes it read the vault again (encryption may have been turned on, or its key replaced, during the run) and lock if it lacks the key. What stays unknown is skipped with a warning, and so is a record that does not decrypt (damaged or changed on the server).
- A change the server refused because the vault changed since the run read it stays in the outbox and goes out again, in the new form, on the next run.
- Turning encryption on starts with a sync and is refused when the account already has a vault, so a device that missed it cannot replace the key by accident.

## Switching Rules

From the issue #5 decision: Taskies E2EE and plaintext sync are mutually exclusive when enabling either on a device.

- **Turning E2EE on** is refused while a CalDAV, WebDAV or DAVx⁵ account exists on the device. Its projects can stay on this device as local projects. The settings page offers that removal. Then:
  1. The user picks a passphrase (twice).
  2. The device makes the DEK, `kid`, a passphrase slot and a recovery key slot, and the vault's seal, and shows the recovery key once. The user must tick "I saved my recovery key" (and may copy or download it) before going on. Nothing is stored or sent before that.
  3. The device creates the vault (`REAUTH_REQUIRED` asks the user to sign in again first), keeps the DEK, and [writes back](#client-rules) every record and file encrypted. Settings shows how far it is.
- **Adding a CalDAV, WebDAV or DAVx⁵ account** is refused while any Taskies account on the device has E2EE on. The same restriction applies when adding CalDAV task lists or choosing a plaintext account for a new or moved project.
- **Turning E2EE off** needs a typed confirmation (the account name) in a dialog that says every record will be stored readable on the server again. The device must be unlocked. See [Turning Off](#turning-off).
- **Changing the passphrase**: unlock state required; replace the passphrase slot with one under the new passphrase. The data is not encrypted again. If someone may know the old passphrase, [replace the key](#replacing-the-key).
- **Recovery**: in the unlock dialog, "Use recovery key" takes the recovery key and a new passphrase, opens a recovery slot, and sets a passphrase slot under the new passphrase.
- Other devices see the vault on their next sync: a device with the DEK for the same `kid` keeps going; one without it locks until the user enters the passphrase there.

### Replacing the Key

"Replace Encryption Key" in Settings is for a lost or stolen device, or a passphrase or recovery key that someone may have seen.

1. The user picks a new passphrase and saves the new recovery key.
2. The device makes a new DEK and `kid`, and sends the new vault with the old key's seal and the old key wrapped under the new one (`POST /api/auth/vault/rotate`). The same request replaces the [sharing key](#shared-lists), so the old one is worth nothing for new list keys. With two-factor authentication the server wants a second step from the last ten minutes. The app asks for it, and until then neither key changes. From then on the server takes only records of the new key. The old passphrase, recovery keys, security keys and password slot no longer unlock anything.
3. It reads the account from the start and writes back every record and file under the new key, with progress in Settings.

An interruption loses nothing: records under the old key still open through the wrapped old key. The next sync goes on, on this device or on any other that was unlocked with the new passphrase. Other devices lock until then; what they changed meanwhile waits and goes out under the new key. Someone who already had the old key and copies of the old records can still read those copies.

### Turning Off

1. The device sets `leaving`, reads the account from the start and writes back every record and file in plaintext, through `POST /api/v1/sync/plaintext`. The vault still exists, so an interruption leaves nothing unreadable; the next sync of this device goes on. Switching encryption on again in Settings stops it, and everything is encrypted again.
2. When nothing encrypted is left, it deletes the groups of its shared lists and leaves those of others. Then it asks the server whether anything still needs the vault (`GET /api/auth/vault/disable`). Only after a yes it signs the end and removes the vault (`POST /api/auth/vault/disable`): a server can keep a signed end that it refuses.
3. It reads what is new once more, for records another device encrypted in between, and writes those back too.

Every other device that holds the key stops and asks once ([Vault Client Rules](#vault-client-rules)). When encryption was turned on again meanwhile, it follows by the proof: it locks, and works after unlocking with the new passphrase. `taskies-mcp` and the plugin for Copilot cannot ask, so they stop until the person says so ([mcp.md](./mcp.md)).

A rewrite takes about one sync request per 500 records, plus, for each attachment, a look at its start and one download and upload when it needs rewriting.

## Recovery and Loss

| Lost | Result |
| --- | --- |
| Passphrase | Unlock with the recovery key and set a new passphrase |
| Sign-in password (reset by email or an administrator) | The password slot turns stale: unlock another way, then replace it |
| A security key | Remove its slot from another unlocked device; the passphrase and recovery key keep working |
| Recovery key | Nothing, while the passphrase is known: make a new one, and remove the old one |
| A device | [Replace the key](#replacing-the-key) from another device, and sign the lost one out |
| Both | The data on the server cannot be decrypted by anyone. Devices that are still unlocked keep their plaintext copy: turn E2EE off there (or export a backup) |
| The key on a device | Unlock again with the passphrase |

## Limits

- **Trust on first use.** A device that has never held the DEK cannot tell a genuine vault from one the server made up, or "E2EE off" from the truth. The settings page shows the state of each account, so the user can notice.
- **Rollback and deletion.** A malicious server can serve an older version of a record, hide a record, or mark it deleted. E2EE protects what records say, not which version a device gets.
- **Codes that nobody compared.** Accepting a key without comparing the code trusts the server to have sent the right one. A hostile server could then put a key of its own in the middle and read that list.
- **Which group a joined list has** comes from the server when a device first gets the list. A member's device only uses groups whose manager's key the person accepted, and keeps the list's group from then on. A server that works with one of those people could still show a device a new list of theirs as one that the member joined.
- **Who wrote something in a shared list.** Any member can write any record of the list, and records name no author. Names of people come from the server; only the compared code says whose key it is.
- **Members see each other.** A group's member list names every account in it, and new members can read what the list held before they joined.
- **Metadata.** See [What the Server Sees](#what-the-server-sees).
- **CalDAV on another device.** The either-or rule is checked when encryption is turned on and when a CalDAV account is added, on the device that does it. A device that already has a CalDAV account and learns from the server that another device turned encryption on keeps both; its CalDAV projects never reach the Taskies account, so nothing crosses over, but the settings page should be used to remove one of them.
- **Added records.** Until a device has found everything under the current key once, it takes an unencrypted record, or one under a replaced key, as one that was not rewritten yet, and encrypts it. So a malicious server can add records of its own on a device that was just unlocked, while encryption or a new key is being rolled out, and after the person restored a server backup. `taskies-mcp` never takes unencrypted records, but opens those under a replaced key.
- **Devices without the key.** A device that has never held the vault's key cannot tell a hidden vault from encryption turned off (trust on first use).
- **Vault read outside the sync transaction.** The server reads the vault before each sync request's transaction, so a push that races the creation of a vault can still store plaintext; the device that turns encryption on rewrites every record afterwards.
- **A signed end of encryption stays valid.** A server that refused one can show it later. The devices ask before they follow it, so what is left is that a person confirms something that nobody did.
- **The proof of key possession does not change** while the key stays the same (rsauth ADR-007): anyone who copies one change or removal request can replay its proof. The apps never log these bodies; replacing the key ends it.
- **Security keys and the served code.** The web app comes from the server, so a server that turns hostile could ship code that reads a key's PRF output. The rules above protect against a curious or compromised API and its logs, not against the origin that serves the app (rsauth ADR-012).
- **The password slot is only as strong as the sign-in password against the server.** Anyone with the server's database plus `AUTH_OPAQUE_SETUP` (a server compromise, or the operator) can guess the password offline at Argon2id cost per guess, and a right guess opens the slot. A long passphrase, a security key, or the recovery key is stronger. Anyone who can reset the password (an administrator, or whoever reads the account's mailbox while recovery by email is on) cannot open the slot, but can make it stale, which is why it never stands alone.
- **A key that leaked before it was replaced** still opens what was copied before. Replacing it protects what the server stores from then on.

## Server Backups

**Older server backups can still be read by the operator.** Turning on encryption protects newly sealed records and files. It does not rewrite earlier backups. Select **Delete Older Server Backups (Recommended)** when saving your recovery key to permanently remove backups made without end-to-end encryption, including any readable copies saved to undo a restore. Leaving it unchecked keeps them until normal retention or a later deletion.

Cleanup runs after sync. If the device goes offline or a record or attachment still needs to sync, finish syncing and choose **Delete Older Server Backups** under **Server Backups** for that account. Restoring an older readable backup puts its contents back on the server until devices seal them again. Cleanup cannot erase separate operator copies, database dumps, storage versions or write-ahead logs.

Server backups ([backup.md](./backup.md#server-backups)) copy an encrypted account's records and files as the server has them: envelopes and encrypted files, which the server cannot read, in a `sealed` collection of the backup file. The operator's backup key encrypts the file around them, so the operator can open the file but still sees only ciphertext. A restore needs no key of the user's: the server writes the envelopes back as they were. Each backup records the account's key id (`kid`) when it was taken; when the passphrase or key changed since, the restore preview warns that the records may not open with the current key. The preview shows only counts per record kind and sizes, which the server sees anyway ([What the Server Sees](#what-the-server-sees)).

## Code Map

| Path | Role |
| --- | --- |
| `packages/crypto` (`taskies-crypto`) | The labels of Taskies on rsauth's formats, and the older keys a new one leads to. Randomness passed in, builds for wasm32 |
| `packages/wasm/crypto` | Bindings to it, a module of its own loaded on demand: `@taskies/wasm/crypto` (`ts/crypto.ts`), with randomness from `crypto.getRandomValues` |
| `packages/core` (`domains/sync`) | Checks of envelopes and the vault rule of each sync request (`admit`) |
| `packages/native/src/keys.rs`, `apps/web/src/sync/keys.ts` | The system's secret store and its commands |
| `apps/web/src/sync/vault.ts` | The vault routes (`GET`, `POST`, `PATCH /api/auth/vault`, `GET /api/auth/vault/next`, `GET /api/auth/vault/retired`, `POST /api/auth/vault/rotate`, `GET` and `POST /api/auth/vault/disable`, a slot's last use) and their error codes |
| `apps/web/src/sync/groups.ts` | The sharing key and the groups of shared lists: open, create, admit, join, replace the sharing key (`replace`) or a group's key (`settle`) |
| `apps/web/src/components/Sharing` | Inviting, comparing codes, and joining |
| `apps/web/src/sync/taskies.ts` | Each run: `standing`, encrypt on push, decrypt on pull, write back what has another form, turn off, encrypted files |
| `apps/web/src/sync/engine.ts` | Enable (`createVault`), disable (`leaving`), replace the key (`prepareKey`, `replaceKey`), where the key stays (`hold`, `rememberKey`), change passphrase, new recovery key, remove a slot (`changeVault`), unlock and recover (`unlockPassphrase`, `unlockRecovery`), add and unlock with a security key (`addKey`, `unlockKey`), the password slot (`unlockPassword`, `addPassword`, `rewrapPassword`, `passwordStale`) |
| `apps/web/src/sync/opaque` | The OPAQUE worker, which returns the export key with each finish |
| `apps/web/src/sync/passphrase` | The passphrase worker: every Argon2id stretch (`unlockPassphrase`, `createVault`, `changeVault` with a passphrase, `newKeys` for a replacement), one worker per call |
| `apps/web/src/components/Accounts/Password.tsx` | "Change password" and the rewrap after it |
| `apps/web/src/sync/webauthn.ts` | The WebAuthn calls for security keys, the way this device reaches them (`keyPath`), the relying party id, and whether this device offers keys |
| `apps/web/src/sync/credentials.ts` | The Android app's bridge to its `credentials` plugin (`apps/apk`, `CredentialPlugin.kt`: Credential Manager) |
| `apps/api/src/routes/assetlinks.rs` | `/.well-known/assetlinks.json` for the Android app |
| `apps/web/src/components/Accounts` | The "End-to-end encryption" section, its slot list and its dialogs |
