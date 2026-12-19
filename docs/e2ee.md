# End-to-End Encryption

Optional end-to-end encryption (E2EE) for Taskies API accounts (issue #5, roadmap A4). With E2EE on, the web, desktop and mobile apps encrypt every record and attachment file before it leaves the device, and the Taskies server stores ciphertext it cannot read. This page is the contract for the format and the rules; change it here first, then in code.

[Optional app links](integrations.md) require a plaintext Taskies account. Disconnect them before enabling encryption.

## Scope

- E2EE is per **Taskies account** and only for Taskies accounts. CalDAV servers and their other clients (DAVx⁵, Thunderbird, Apple Reminders) cannot decrypt the data, so E2EE and CalDAV never run on the same device at the same time (see [Switching Rules](#switching-rules)). EteSync accounts encrypt on their own and are not affected.
- Data on the device stays plaintext: search, filters, the calendar, boards and reminders work as before. Protecting the device (disk encryption, screen lock) is the operating system's job.
- Backups are local exports and stay plaintext unless the user sets a backup password, which encrypts the whole archive with age ([backup.md](./backup.md)). E2EE does not change backups.
- The server never needs to read a record to answer a request: the client holds all of an account's data and runs search, filters and paging on it ([sync.md](./sync.md#the-client-holds-the-data)), so an encrypted account uses the same endpoints and the same client code path as a plaintext one.
- The API serves no MCP tools. `taskies-mcp` serves AI clients for E2EE accounts on both transports: over stdio on the user's device, and over HTTP on a separate MCP server whose sign-in page unlocks the vault with the sign-in password's [password slot](#password-slot) (or the passphrase or a recovery key) and keeps the DEK in memory while connected ([mcp.md](./mcp.md#sign-in)). Either way the API server sees ciphertext only, but the HTTP MCP server's operator can read the tasks of everyone connected there ([mcp.md](./mcp.md#trust)).

## Threat Model

| Attacker | Protected | Not protected |
| --- | --- | --- |
| Someone who reads the server's database, files or backups (an operator, a breach, a subpoena) | The content of every record: titles, notes, project and label names, dates, recurrence, settings, time entries, attachment names, types and bytes | The [metadata](#what-the-server-sees) below. An offline guessing attack on the encryption passphrase, slowed down by Argon2id |
| A server that changes what it stores or sends (a compromised or malicious server) | Records cannot be read, changed, or swapped between records or accounts without the device noticing (authenticated encryption bound to kind, id and key id). The vault cannot be turned off, rolled back or changed without the key (its seal, its epoch and the sealed "off" keyring), so a device that holds the key never starts pushing plaintext | Serving a vault of another key: devices that hold the key stop, others lock (a denial of service, not a leak). Deleting records, hiding records, or serving an older version of a record (rollback). A brand-new device trusts the first vault it sees ([Limits](#limits)) |
| Someone on the network | Everything, through HTTPS; E2EE adds nothing here | |
| Someone with the unlocked device, or malware on it | Nothing: the key is cached on the device after unlock, like the sign-in token | |

The sign-in password and the encryption passphrase are separate. Password sign-in is OPAQUE, so the server never sees the sign-in password either; it never sees the encryption passphrase, the data key, the recovery key, or the export key of a [password slot](#password-slot).

## What the Server Sees

For every record: `kind`, `id`, `seq`, `updatedAt`, whether it is deleted, and the size of its ciphertext (padded, see [Records](#records)). For attachment files: the size of the encrypted file. Ids are random on the devices that make them, but a few are fixed (`inbox`, `settings`, the `today` view), and a CalDAV-made label id contains its name (`caldav-<name>`), which then stays visible. The server also sees when the user syncs, from where, and how many records of each kind exist.

## Key Hierarchy

| Key | What it is | Where it lives |
| --- | --- | --- |
| Data key (DEK) | 256 random bits, one per Taskies account, with a random key id (`kid`, 128 bits) | Wrapped once per slot in the account's [key vault](#key-vault); plaintext only in the device's secret store after unlock |
| Passphrase key | Argon2id of the encryption passphrase (Unicode NFC, UTF-8) with a random 128-bit salt | Never stored; derived on unlock |
| Recovery key | 256 random bits shown once to the user | Only with the user (printed or in a password manager) |
| Password slot key | HKDF-SHA256 of the OPAQUE export key of the sign-in password with the slot's random salt ([Password Slot](#password-slot)) | Never stored; derived at sign-in |

The DEK is wrapped (encrypted) with XChaCha20-Poly1305 under the passphrase key and, separately, under the recovery key. Changing the passphrase rewraps the DEK and keeps the data as it is. Records and files are encrypted with the DEK directly; every use has its own associated data, so a ciphertext made for one purpose never opens as another.

### Argon2id Parameters

Passphrase slots use rsauth's Argon2id defaults: **m = 64 MiB (65536 KiB), t = 10, p = 1**, 32-byte output. That is well above OWASP's minimum configurations for Argon2id (19 MiB with t = 2, or 46 MiB with t = 1) and uses the memory of RFC 9106's second recommended option; p is 1 because WebAssembly in the browser has one thread. The release WebAssembly build takes about 0.6 s per unlock in V8 on a current x86 machine, so roughly 1 s in a laptop browser and 2 to 3 s on a phone; t is what was raised to get there, as 64 MiB is as much memory as phones handle well. The parameters are stored with the slot, so they can grow later; rsauth's client refuses parameters outside its bounds, so a server cannot make a device hang or run out of memory with huge values.

The stretch runs in a Web Worker of its own (`apps/web/src/sync/passphrase`), never on the page's thread: unlocking with the passphrase (`unlockPassphrase`), turning encryption on (`createVault`), and a change that sets a new passphrase (`changeVault` with `passphrase`, also after a recovery). The page stays responsive and shows a spinner on the button while it runs, in the browser and in every Tauri web view. Each call starts a worker, sends it the passphrase (and for a change, the DEK), and terminates it with the answer, so the passphrase, the DEK, and the 64 MiB of Argon2 memory leave with the worker's heap, and the page's WebAssembly memory, which never shrinks, does not grow by that much. The DEK reaches the page as the base64url string it is kept as anyway; it is never logged or stored outside the device's key store. Changes without a passphrase (recovery keys, security keys, removals) take no stretching and run on the page.

The passphrase must have at least 12 characters. It protects the DEK against offline guessing by anyone who has the server's data, so the settings page asks for a long one and suggests a password manager.

### Recovery Key

rsauth's recovery key: 32 random bytes plus a 2-byte checksum (the first two bytes of SHA-256 of the key), written in Crockford base32 (no `I`, `L`, `O`, `U`) as 11 groups of 5 characters, for example `7XQ4M-2B9KD-...`. Typing is forgiving: case, spaces and dashes do not matter, and `I`, `L` read as `1` and `O` as `0`. A wrong checksum is reported as a typo before any decryption is tried.

## Key Vault

The keys live in the account's key vault in rsauth (`/api/auth/vault`, [rsauth ADR-007](https://github.com/atb00ker/rsauth/blob/main/docs/adr/007-e2ee-vault.md)), through rsauth's client library (`rsauth::vault`, bound in `@taskies/wasm/crypto`). The vault holds the DEK wrapped once per **slot**, and any one slot unlocks: one passphrase, any number of recovery keys (up to 10), up to 10 security keys or passkeys (see [Security Keys](#security-keys)), and one sign-in password (see [Password Slot](#password-slot)). It also holds a seal (an HMAC with the DEK over the whole vault), an `epoch` that grows with every change, and a verifier of a proof of key possession that the server checks before it accepts any change, rotation or removal, so a stolen session alone cannot change or turn off the vault. Records and files keep the formats below, with the same DEK and `kid`.

### Vault Client Rules

- At the start of every run, the Taskies adapter reads `GET /api/auth/vault` (404: none). Encryption is on exactly while the account has a vault, with the vault's `kid`: the device pushes only envelopes of that `kid`, and is locked without the DEK. It stores the vault's `kid` in the account's `state` (`vault`) and the highest epoch it saw for the account (`vaultEpoch`).
- **Epochs never go back for the account.** A vault whose `epoch` is below `vaultEpoch` stops sync with the forged-keys error, whatever its `kid`: rsauth starts every new vault above the account's last one (`GET /api/auth/vault/next`), so epochs rise for the life of the account, across vaults of new keys. `vaultEpoch` stays when the vault is removed or replaced. A device that holds the DEK of the vault's `kid` also checks the seal (`checkVault`). A new vault starts at the higher of the epoch `GET /api/auth/vault/next` names and one above `vaultEpoch`.
- **Trust after a vault.** A device that holds a key takes "no vault" as off only when the [keyring](#keyring) says off for the held key's `kid` with a seal that verifies with it (`keyringOff`), and follows a vault of another `kid` only after the same proof (it remembers the released `kid` in `state`, `released`). Otherwise it stops syncing with the forged-keys error, so a server cannot swap in a key of its own and then hide the vault to turn encryption off. The device looks for the keyring in the last one it pulled (`state.keyring`), then reads the account from the start. rsauth cannot give this proof itself: removing a vault needs a proof of key possession that only the server checks, so a device cannot tell a removal by a holder of the key from a server that hides the vault.
- **Turning on**: as in [Switching Rules](#switching-rules): the device creates the vault (`createVault`, `POST /api/auth/vault`), stores the DEK, and rewrites every record. `REAUTH_REQUIRED` asks the user to sign in again first.
- **Turning off**: the device keeps the keyring saying off for its `kid` (`keyringOff`) in `state` (`off`), removes the vault (`POST /api/auth/vault/disable`, with the proof), pushes that keyring, and rewrites every record in plaintext. If the answer to the removal is lost, the next sync finds no vault and finishes turning off from `off`.
- **Changing the passphrase**, **a new recovery key**, **a new security key**, **removing a slot**: `changeVault` and `PATCH /api/auth/vault`. The last slot cannot be removed, nor the last one next to a password slot. A conflict (`VAULT_CONFLICT`, another device changed the vault) reads the vault again and asks the user to retry.
- **Recovery**: "Use recovery key" opens a recovery slot and then sets a new passphrase.
- The settings page lists every slot with its label, kind and last use, offers "Make a new recovery key", "Add security key" (where the browser can), "Change passphrase" (or "Add passphrase" when the vault has none), and removing any slot, the passphrase too, while another remains, and warns while only one slot is left. Adding and removing rewraps the same DEK, so no record is encrypted again. Without a passphrase slot, the unlock screen offers a security key or the recovery key (which sets a new passphrase).

### Security Keys

A hardware security key or a passkey unlocks the vault through the WebAuthn PRF extension (CTAP2 `hmac-secret` underneath; [rsauth ADR-012](https://github.com/atb00ker/rsauth/blob/main/docs/adr/012-vault-security-keys.md)). The key returns a 32-byte secret for the slot's salt, and the slot wraps the DEK under a key derived from it. `rsauth::vault::prf` builds every option and reads every credential (`securityKeyOptions`, `evaluationOptions`, `unlockOptions`, `readCreated`, `unlockSecurityKey` in `@taskies/wasm/crypto`); `apps/web/src/sync/webauthn.ts` only calls `navigator.credentials`.

- **Relying party id: the page's hostname** (`location.hostname`) where the page's own WebAuthn runs (browsers, the Windows app). A browser lets a page use only credentials of its own site, and vault keys are never verified by a server, so they need neither the server's `AUTH_WEBAUTHN_RP_ID` nor its sign-in settings. In the Android app it is **the server's hostname** (the account's URL), which Credential Manager checks against the server's [Digital Asset Links](#android-app). Each slot stores its `rpId`, sealed with the vault: a device offers only slots bound to its relying party id, and a server cannot move a slot to another one unnoticed. The same key used from two hostnames is two credentials and two slots. A page on an IP address cannot use keys (WebAuthn needs a domain name or `localhost`).
- **Adding** (unlocked, in Settings): a name, then two touches. The first makes a vault-only credential (user verification required, so a lost key needs its PIN or fingerprint too; the user handle is a hash of the vault's `kid`, never a sign-in passkey's), asking for PRF on a new random salt; a key without PRF is refused at once (`NoPrf`: "This key can't unlock encryption. Try another key or a passkey."). The second evaluates the salt again, and the slot is sent (`changeVault`, `PATCH /api/auth/vault`) only after that output opens it, since some authenticators give another output after creation. A platform that gives no output at creation wraps with the second touch's output.
- **Unlocking**: "Use security key" on the unlock screen, shown when the vault has a slot for this hostname. One touch of any such key opens its slot (`unlockOptions` names every credential with its own salt), with the same seal and rollback checks as a passphrase; the slot's last use is recorded.
- **Removing**: like a recovery key, from the slot list; the last slot stays.
- **The output never leaves the device.** The vault's routes take only the wrapped slot; no credential is sent anywhere (`withoutPrf` strips one if a later flow must post it), nothing logs one, and the DEK it opens is cached as after a passphrase unlock.
- **Where it is offered**: see [Where Keys Work](#where-keys-work). `taskies-mcp` does not use security key slots.

### Password Slot

The sign-in password unlocks too, with no passphrase prompt ([rsauth ADR-016](https://github.com/atb00ker/rsauth/blob/main/docs/adr/016-vault-password-slots.md)). Every OPAQUE sign-in, sign-up, password change, and enrollment gives the client a 64-byte **export key** that the server never sees and cannot compute, the same for every sign-in with one registration of the password. A `password` slot wraps the DEK under `HKDF-SHA256(export_key, salt, "rsauth/vault/kek/password/v1")` with a random 32-byte salt, sealed with the vault like the other slots (`unlockPassword`, `wrapPassword` in `@taskies/wasm/crypto`). It needs password sign-in and the vault on the server.

- **The export key stays in memory.** The OPAQUE worker hands it to the page with the finish (the buffer is transferred, so the worker keeps no copy); the engine uses it once and zeroes the array (`fill(0)`), and the WebAssembly calls zero the array they get and their own copy. It is never sent, logged, or stored. JavaScript cannot wipe every copy a garbage collector may have made, which rsauth ADR-016 accepts.
- **Adding** (unlocked, Settings, "Unlock with my password"): the person types the sign-in password; the app signs in once more over OPAQUE for the export key (and signs that session out again, or leaves a second step it asks for to expire), then adds the slot with `PATCH /api/auth/vault`.
- **Never alone.** A vault of password slots only is refused by the client and the server ("A password slot cannot be the only slot"): an administrator's enrollment or a recovery by email gives a new password whose export key cannot open the slot, so a lone password slot would let anyone who reads the person's mailbox destroy the data. Settings explains this when adding the slot, and does not offer to remove the last other way to unlock while a password slot exists.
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
| macOS app | WKWebView | No | WKWebView, and Apple's native `ASAuthorization` passkey APIs (which have PRF since macOS 15 and iOS 18), work only for relying parties listed as the app's associated domains (`webcredentials`), fixed in the signed app at build time ([Apple: Supporting passkeys][apple-passkeys]). A self-hosted server cannot be listed there |
| iOS app | WKWebView | No | As on macOS |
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

All binary values are base64url without padding. Associated data (AAD) is a list of fields, each written as a 4-byte big-endian length and its bytes, after a fixed label that names the purpose and version.

### Keyring

One record of kind `keyring`, id `keyring`, synced like the others but not encrypted. It says that encryption with key `kid` was turned off by a holder of that key: the device that removes the vault makes it, and devices that hold the key need it to accept "no vault" ([Trust after a vault](#vault-client-rules)). It holds no key material. The server checks its shape and never its contents.

```json
{
  "id": "keyring",
  "v": 1,
  "kid": "3q2-7wAAAAAAAAAAAAAAAA",
  "seal": { "nonce": "...", "tag": "..." },
  "updatedAt": 1796376600000
}
```

| Field | Meaning |
| --- | --- |
| `v` | Format version, `1` |
| `kid` | Key id of the DEK that was turned off (16 random bytes) |
| `seal` | A Poly1305 tag made with that DEK over every other field (XChaCha20-Poly1305 with an empty message). AAD: `taskies/keyring/v1`, `v`, `kid`, `updatedAt` |
| `updatedAt` | When encryption was turned off, in milliseconds; later than the keyring the device last saw |

A device takes a keyring as proof only when it has this exact shape (no unknown fields), its `kid` is the held key's, and its seal verifies with that key. One keyring exists per account; a newer one (of a later key) replaces an older one.

### Records

When E2EE is on, the `data` of every record of a content kind (`projects`, `sections`, `labels`, `tasks`, `filters`, `views`, `settings`, `timeEntries`, `attachments`) is an envelope:

```json
{ "e2ee": 1, "kid": "...", "nonce": "...", "ct": "..." }
```

- `ct` is XChaCha20-Poly1305 with the DEK and a random 24-byte `nonce` over the record's JSON (what the device would push in plaintext), padded with spaces to a multiple of 256 bytes so the size reveals less. AAD: `taskies/record/v1`, `kid`, `kind`, `id`. A ciphertext moved to another record, kind or key fails to open.
- `id`, `kind`, `seq`, `updatedAt` and deletions (`data: null`) stay plaintext: sync needs them.
- An envelope is at most 256 KiB like any record, which leaves about 190 KiB for the record's JSON.

### Attachments

The `attachments` record is an envelope with one more field, `size`: the byte length of the encrypted file, which the server checks on upload and counts against the quota.

```json
{ "e2ee": 1, "kid": "...", "nonce": "...", "ct": "...", "size": 1048620 }
```

The file is encrypted before upload as `TKE1` (4 bytes), a random 24-byte nonce, and the XChaCha20-Poly1305 ciphertext of the bytes, so it is 44 bytes larger than the file (at most 25 MiB plus 44 bytes). AAD: `taskies/blob/v1`, `kid`, attachment id. The record inside the envelope keeps the real name, type, size and SHA-256; the device checks the SHA-256 of the decrypted file after download.

**Change from the first design.** The first design put the SHA-256 of the encrypted file in the plaintext record, for the server's checksum check. Encryption with a random nonce gives new bytes every time, so the device would have to keep the encrypted copy from the moment the record is pushed until the upload succeeds (perhaps days later, offline), or derive the nonce from the content (a deterministic scheme of our own). Neither is worth it: the server checks the size, the `X-Content-SHA256` header still guards the upload in transit, and the AEAD tag protects the content end to end.

## Server Rules

- The account's key vault decides what is accepted. The API reads it (`kid` only, `Vaults`) before each sync request's transaction.
  - With a vault: plaintext content is rejected with reason `invalid` and the message "End-to-end encryption is on for this account: unlock encryption to sync this change.", and an envelope must carry the vault's `kid`, or it is rejected with reason `invalid` ("This record is encrypted with another key than the account's key vault ..."), so records of two keys never mix.
  - Without a vault: envelopes are rejected with reason `invalid` ("End-to-end encryption is off for this account."), so the server never mixes ciphertext into an account that devices treat as plaintext.
  - Deletions of content are always accepted.
- `keyring` is a record kind of the sync API ([sync.md](./sync.md)). Its data must have the [keyring](#keyring) shape: `v` 1, a 16-byte `kid` and a seal; the server cannot check the seal. It is accepted with or without a vault and judged like any record (`base` and `updatedAt`), and its deletion is always refused ("The keyring cannot be deleted."), so devices that hold the key can always find it.
- A content record whose `data` has an `e2ee` field must be a well-formed envelope (no other fields, base64url values, a 24-byte nonce, `size` for attachments and only for them); the server skips the domain checks for it.
- Attachment files: an envelope's `size` must be more than 44 bytes (the overhead of an encrypted file) and at most 25 MiB plus 44 bytes. For an envelope the upload checks the envelope's `size`, that the bytes start with `TKE1` (so no plaintext file lands next to an encrypted record), and the `X-Content-SHA256` header when sent; downloads go out as `application/octet-stream` named after the attachment id.

## Client Rules

- The keyring is not a store kind: the Taskies adapter keeps the last keyring it saw in the account's `state` (`keyring`, `keyringSeq`, the `base` of the next keyring push), with `cursor`, the vault's `kid` and the account's highest epoch (`vault`, `vaultEpoch`), `pending` while a keyring is to be pushed, and `rewrite` while records and files are to be rewritten. The engine keeps the last vault header it read in memory, for the settings page.
- The DEK and its `kid` are cached in the `secrets` store under `e2ee:` plus the account id after unlock, next to the session token, and are removed with the account. Signing out keeps them, as signing in again needs no passphrase.
- Push: while the account has a vault, the adapter encrypts every outgoing record. A device without the vault's DEK is **locked**: it pushes nothing, stores nothing it pulls, and shows "Locked: enter your encryption passphrase". It never pushes plaintext.
- Turning encryption on starts with a sync and is refused when the account already has a vault, so a device that missed it cannot replace the key and strand what was encrypted.
- Pull: records are decrypted before they reach the store. While the account has a vault, a plaintext record is ignored with a warning: an honest server refuses plaintext while the vault exists, so what it still holds is older than the vault and gets rewritten. An envelope of a key the device lacks: with the vault and without its DEK, the device locks, stopping right before that record (the cursor stays there); without a vault, the device reads the vault again (encryption may have been turned on during the run) and locks if one turned up; otherwise, or for a key other than the vault's, the record is a leftover and is skipped with a warning. A record that fails to decrypt with the right key (damaged or changed on the server) is skipped with a warning.
- Keyring conflicts: when another device pushed a keyring first, the newer one (by `updatedAt`) wins: an older pending keyring of this device is dropped, a newer one goes out again on top of the other.
- A change the server refused as `invalid` because encryption was turned on or off since the run read the vault stays in the outbox and goes out again, in the new form, on the next run.
- A rewrite is done only when every rewritten record was accepted and every file was rewritten; a record refused in the meantime (a conflict with another device's edit) is rewritten again on the next run, so no plaintext stays behind.
- Attachments: files are encrypted right before upload and decrypted right after download; a decrypted file whose SHA-256 differs from its record is refused.

## Switching Rules

From the issue #5 decision: E2EE and third-party sync are mutually exclusive.

- **Turning E2EE on** is refused while any CalDAV account exists on the device: "Remove the CalDAV account first (its projects can stay on this device as local projects)." The settings page offers that removal. Then:
  1. The user picks a passphrase (twice).
  2. The device makes the DEK, `kid`, a passphrase slot and a recovery key slot, and the vault's seal, and shows the recovery key once. The user must tick "I saved my recovery key" (and may copy or download it) before going on. Nothing is stored or sent before that.
  3. The device creates the vault, stores the DEK, and rewrites every record of the account: it reads every live record on the server from the start and pushes each one back encrypted (local changes still waiting go out encrypted as well), then re-uploads attachment files encrypted.
- **Adding a CalDAV account** is refused while any Taskies account on the device has E2EE on: "End-to-end encryption is on for (account name). CalDAV apps cannot read encrypted data: turn encryption off for that account first (Settings, Accounts)." For the same reason, while it is on, "Add task lists" is refused, new projects and "Move to account" do not offer CalDAV accounts, so no record moves from an encrypted account to a server that keeps it in plain text.
- **Turning E2EE off** needs a typed confirmation (the account name) in a dialog that says every record will be stored readable on the server again. The device must be unlocked; it removes the vault, pushes the keyring that says off (sealed with the DEK), rewrites every record and file in plaintext, and keeps the DEK so it can still read stragglers.
- **Changing the passphrase**: unlock state required; replace the passphrase slot with one under the new passphrase. The data is not re-encrypted. If the old passphrase may be known to someone who also has the server's data, turn E2EE off and on again to get a new DEK.
- **Recovery**: in the unlock dialog, "Use recovery key" takes the recovery key and a new passphrase, opens a recovery slot, and sets a passphrase slot under the new passphrase.
- Other devices see the vault on their next sync: a device with the DEK for the same `kid` keeps going; one without it locks until the user enters the passphrase there.

A rewrite takes as many sync requests as there are records divided by 500, plus one upload per attachment file. Another device that syncs during a rewrite may briefly fail to open an attachment file whose record already changed form; it gets it on a later try.

## Recovery and Loss

| Lost | Result |
| --- | --- |
| Passphrase | Unlock with the recovery key and set a new passphrase |
| Sign-in password (reset by email or an administrator) | The password slot turns stale: unlock another way, then replace it |
| A security key | Remove its slot from another unlocked device; the passphrase and recovery key keep working |
| Recovery key | Nothing, while the passphrase is known; turning E2EE off and on makes a new one |
| Both | The data on the server cannot be decrypted by anyone. Devices that are still unlocked keep their plaintext copy: turn E2EE off there (or export a backup) |
| The device's cached key | Unlock again with the passphrase |

## Limits

- **Trust on first use.** A device that has never held the DEK cannot tell a genuine vault from one the server made up, or "E2EE off" from the truth. The settings page shows the state of each account, so the user can notice.
- **Rollback and deletion.** A malicious server can serve an older version of a record, hide a record, or mark it deleted. E2EE protects what records say, not which version a device gets.
- **Metadata.** See [What the Server Sees](#what-the-server-sees).
- **CalDAV on another device.** The either-or rule is checked when encryption is turned on and when a CalDAV account is added, on the device that does it. A device that already has a CalDAV account and learns from the server that another device turned encryption on keeps both; its CalDAV projects never reach the Taskies account, so nothing crosses over, but the settings page should be used to remove one of them.
- **Off, on and off again while a device was away.** One keyring exists per account, so a device that holds a key and missed the "off" of that key finds only the "off" of a later key. It cannot tell that from a server's downgrade, stops with an error, and is fixed by removing the account on that device and adding it again.
- **Devices without the key.** A device that has never held the vault's key cannot tell a hidden vault from encryption turned off (trust on first use).
- **Vault read outside the sync transaction.** The server reads the vault before each sync request's transaction, so a push that races the creation of a vault can still store plaintext; the device that turns encryption on rewrites every record afterwards.
- **The proof of key possession does not change** while the key stays the same (rsauth ADR-007): anyone who copies one change or removal request can replay its proof. The apps never log these bodies; turning encryption off and on again makes a new key.
- **Security keys and the served code.** The web app comes from the server, so a server that turns hostile could ship code that reads a key's PRF output. The rules above protect against a curious or compromised API and its logs, not against the origin that serves the app (rsauth ADR-012).
- **The password slot is only as strong as the sign-in password against the server.** Anyone with the server's database plus `AUTH_OPAQUE_SETUP` (a server compromise, or the operator) can guess the password offline at Argon2id cost per guess, and a right guess opens the slot. A long passphrase, a security key, or the recovery key is stronger. Anyone who can reset the password (an administrator, or whoever reads the account's mailbox while recovery by email is on) cannot open the slot, but can make it stale, which is why it never stands alone.
- **No key rotation without a rewrite.** Turning E2EE off and on again is the way to get a new DEK.

## Server Backups

Server backups ([backup.md](./backup.md#server-backups)) copy an encrypted account's records and files as the server has them: envelopes and encrypted files, which the server cannot read, in a `sealed` collection of the backup file. The operator's backup key encrypts the file around them, so the operator can open the file but still sees only ciphertext. A restore needs no key of the user's: the server writes the envelopes back as they were. Each backup records the account's key id (`kid`) when it was taken; when the passphrase or key changed since, the restore preview warns that the records may not open with the current key. The preview shows only counts per record kind and sizes, which the server sees anyway ([What the Server Sees](#what-the-server-sees)).

## Code Map

| Path | Role |
| --- | --- |
| `packages/crypto` (`taskies-crypto`) | The formats and the cryptography: the sealed "off" keyring, envelopes, blobs. Pure Rust on RustCrypto's `chacha20poly1305`, randomness passed in, builds for wasm32; slots, passphrases and recovery keys are rsauth's (`rsauth::vault`) |
| `packages/wasm/crypto` | Bindings to it, a module of its own loaded on demand: `@taskies/wasm/crypto` (`ts/crypto.ts`), with randomness from `crypto.getRandomValues` |
| `packages/core` (`domains/sync`) | Structural checks of keyrings and envelopes, the vault rule of each sync request |
| `apps/web/src/sync/vault.ts` | The vault routes (`GET`, `POST`, `PATCH /api/auth/vault`, `GET /api/auth/vault/next`, `POST /api/auth/vault/disable`, a slot's last use) and their error codes |
| `apps/web/src/sync/taskies.ts` | Each run: read and check the vault, the trust-after-vault rule, encrypt on push, decrypt on pull, lock, rewrite, push the "off" keyring |
| `apps/web/src/sync/engine.ts` | Enable (`createVault`), disable (`disableVault`, `keyringOff`), change passphrase, new recovery key, remove a slot (`changeVault`), unlock and recover (`unlockPassphrase`, `unlockRecovery`), add and unlock with a security key (`addKey`, `unlockKey`), the password slot (`unlockPassword`, `addPassword`, `rewrapPassword`, `passwordStale`) |
| `apps/web/src/sync/opaque` | The OPAQUE worker, which returns the export key with each finish |
| `apps/web/src/sync/passphrase` | The passphrase worker: every Argon2id stretch (`unlockPassphrase`, `createVault`, `changeVault` with a passphrase), one worker per call |
| `apps/web/src/components/Accounts/Password.tsx` | "Change password" and the rewrap after it |
| `apps/web/src/sync/webauthn.ts` | The WebAuthn calls for security keys, the way this device reaches them (`keyPath`), the relying party id, and whether this device offers keys |
| `apps/web/src/sync/credentials.ts` | The Android app's bridge to its `credentials` plugin (`apps/apk`, `CredentialPlugin.kt`: Credential Manager) |
| `apps/api/src/routes/assetlinks.rs` | `/.well-known/assetlinks.json` for the Android app |
| `apps/web/src/components/Accounts` | The "End-to-end encryption" section, its slot list and its dialogs |
