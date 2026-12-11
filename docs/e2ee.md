# End-to-End Encryption

Optional end-to-end encryption (E2EE) for Taskies API accounts (issue #5, roadmap A4). With E2EE on, the web, desktop and mobile apps encrypt every record and attachment file before it leaves the device, and the Taskies server stores ciphertext it cannot read. This page is the contract for the format and the rules; change it here first, then in code.

## Scope

- E2EE is per **Taskies account** and only for Taskies accounts. CalDAV servers and their other clients (DAVx⁵, Thunderbird, Apple Reminders) cannot decrypt the data, so E2EE and CalDAV never run on the same device at the same time (see [Switching Rules](#switching-rules)).
- Data on the device stays plaintext: search, filters, the calendar, boards and reminders work as before. Protecting the device (disk encryption, screen lock) is the operating system's job.
- Backups are local exports and stay plaintext unless the user sets a backup password, which encrypts the whole archive with age ([backup.md](./backup.md)). E2EE does not change backups.
- The server never needs to read a record to answer a request: the client holds all of an account's data and runs search, filters and paging on it ([sync.md](./sync.md#the-client-holds-the-data)), so an encrypted account uses the same endpoints and the same client code path as a plaintext one.
- The API serves no MCP tools. `taskies-mcp` over stdio and the desktop app's MCP, which run on the user's device with the data key, are the way to use AI clients with an E2EE account ([mcp.md](./mcp.md#stdio)). The hosted HTTP transport of `taskies-mcp` would need the data key on the server, which defeats E2EE, so for an E2EE account every tool there answers "Your data is end-to-end encrypted, so this server cannot read it."

## Threat Model

| Attacker | Protected | Not protected |
| --- | --- | --- |
| Someone who reads the server's database, files or backups (an operator, a breach, a subpoena) | The content of every record: titles, notes, project and label names, dates, recurrence, settings, time entries, attachment names, types and bytes | The [metadata](#what-the-server-sees) below. An offline guessing attack on the encryption passphrase, slowed down by Argon2id |
| A server that changes what it stores or sends (a compromised or malicious server) | Records cannot be read, changed, or swapped between records or accounts without the device noticing (authenticated encryption bound to kind, id and key id). The keyring cannot be turned off, rolled back or changed without the key, so a device that holds the key never starts pushing plaintext | Replacing the keyring with one of another key: devices then lock (a denial of service, not a leak). Deleting records, hiding records, or serving an older version of a record (rollback). A brand-new device trusts the first keyring it sees ([Limits](#limits)) |
| Someone on the network | Everything, through HTTPS; E2EE adds nothing here | |
| Someone with the unlocked device, or malware on it | Nothing: the key is cached on the device after unlock, like the sign-in token | |

The sign-in password and the encryption passphrase are separate. The server sees the sign-in password at sign-in (rsauth hashes it); it never sees the encryption passphrase, the data key or the recovery key.

## What the Server Sees

For every record: `kind`, `id`, `seq`, `updatedAt`, whether it is deleted, and the size of its ciphertext (padded, see [Records](#records)). For attachment files: the size of the encrypted file. Ids are random on the devices that make them, but a few are fixed (`inbox`, `settings`, the `today` view), and a CalDAV-made label id contains its name (`caldav-<name>`), which then stays visible. The server also sees when the user syncs, from where, and how many records of each kind exist.

## Key Hierarchy

| Key | What it is | Where it lives |
| --- | --- | --- |
| Data key (DEK) | 256 random bits, one per Taskies account, with a random key id (`kid`, 128 bits) | Wrapped once per slot in the account's [key vault](#key-vault) (before the vault, twice in the keyring); plaintext only in the device's secret store after unlock |
| Passphrase key | Argon2id of the encryption passphrase (Unicode NFC, UTF-8) with a random 128-bit salt | Never stored; derived on unlock |
| Recovery key | 256 random bits shown once to the user | Only with the user (printed or in a password manager) |

The DEK is wrapped (encrypted) with XChaCha20-Poly1305 under the passphrase key and, separately, under the recovery key. Changing the passphrase rewraps the DEK and keeps the data as it is. Records and files are encrypted with the DEK directly; every use has its own associated data, so a ciphertext made for one purpose never opens as another.

### Argon2id Parameters

Defaults: **m = 64 MiB (65536 KiB), t = 10, p = 1**, 32-byte output. That is well above OWASP's minimum configurations for Argon2id (19 MiB with t = 2, or 46 MiB with t = 1) and uses the memory of RFC 9106's second recommended option; p is 1 because WebAssembly in the browser has one thread. The release WebAssembly build takes about 0.6 s per unlock in V8 on a current x86 machine, so roughly 1 s in a laptop browser and 2 to 3 s on a phone; t is what was raised to get there, as 64 MiB is as much memory as phones handle well. The parameters are stored with the wrap, so they can grow later without breaking old keyrings. A device refuses parameters outside m 19 MiB to 256 MiB, t 1 to 32, p 1 to 4, so a server cannot make a device hang or run out of memory with huge values.

The passphrase must have at least 12 characters. It protects the DEK against offline guessing by anyone who has the server's data, so the settings page asks for a long one and suggests a password manager.

### Recovery Key

32 random bytes plus a 2-byte checksum (the first two bytes of SHA-256 of the key), written in Crockford base32 (no `I`, `L`, `O`, `U`) as 11 groups of 5 characters, for example `7XQ4M-2B9KD-...`. Typing is forgiving: case, spaces and dashes do not matter, and `I`, `L` read as `1` and `O` as `0`. A wrong checksum is reported as a typo before any decryption is tried.

## Key Vault

The keys live in the account's key vault in rsauth (`/api/auth/vault`, [rsauth ADR-007](https://github.com/host39/rsauth/blob/main/docs/adr/007-e2ee-vault.md)), through rsauth's client library (`rsauth::vault`, bound in `@taskies/wasm/crypto`). The vault holds the DEK wrapped once per **slot**, and any one slot unlocks: one passphrase, any number of recovery keys (up to 10), and up to 10 security keys or passkeys (see [Security Keys](#security-keys)). It also holds a seal (an HMAC with the DEK over the whole vault), an `epoch` that grows with every change, and a verifier of a proof of key possession that the server checks before it accepts any change, rotation or removal, so a stolen session alone cannot change or turn off the vault. Records and files keep the formats below, with the same DEK and `kid`.

### Moving From the Keyring

Accounts that turned encryption on before the vault keep their DEK and `kid`; nothing is re-encrypted.

1. A device that holds the DEK of an enabled keyring, and finds no vault, creates one (`moveKeyring`): the keyring's two wraps become a `passphrase` slot and a `recovery_key` slot of scheme `taskies/keyring/v1`, unchanged, sealed with the DEK. The old passphrase and recovery key keep working. Creating a vault needs a recent sign-in (`AUTH_RECENT_SIGNIN_MINUTES`); a device whose session is older keeps using the keyring and moves it after the next sign-in.
2. The scheme `taskies/keyring/v1` opens those slots with the keyring's wrap formats (`taskies-crypto`, `legacy.rs`). Their associated data binds the `kid` (and, for the passphrase, the Argon2id parameters), so a server cannot build a slot that yields a key of its own; Argon2id parameters above 128 MiB or 16 passes are refused.
3. When a legacy slot unlocks, the device replaces it with an `rsauth/v1` slot of the same secret (it has the passphrase or recovery key at that moment).
4. The keyring record stays on the server, read-only, for one release, so devices on the previous version keep locking correctly. A device deletes it as soon as the vault's passphrase or recovery slots no longer match the keyring's wraps (after a passphrase change or a new recovery key), so an old secret stops working; devices on the previous version then stop syncing until they are updated. The keyring kind is removed from the sync API in the release after.

### Vault Client Rules

- At the start of every run, the Taskies adapter reads `GET /api/auth/vault` (404: none). A device that holds the DEK of the vault's `kid` checks the seal and that the `epoch` is not below the highest one it stored for the account (`checkVault`); otherwise it stops syncing the account with the forged-keyring error. It stores the epoch it checked in the account's `state` (`vaultEpoch`), with the vault's `kid` (`vault`). A new vault (turning encryption on, or moving a keyring) starts at the epoch `GET /api/auth/vault/next` names, above every vault the account had, so epochs never go back for the account (a server from before start epochs answers 404 there, and the vault starts at 1).
- With a vault, encryption is on with the vault's `kid`, whatever the keyring record says: the device pushes only envelopes of that `kid`, and is locked without the DEK. Pulled keyring records are kept in `state` for the move but no longer decide anything.
- No vault but a keyring: the keyring rules above apply.
- **Trust after a vault.** A device that holds a key takes "no vault" as off only when a keyring says off for the held key's `kid` with a seal that verifies with it (`keyringOff`), and follows a vault of another `kid` only after the same proof (it remembers the released `kid` in `state`, `released`). Otherwise it stops syncing with the forged-keyring error, so a server cannot swap in a key of its own and then hide the vault to turn encryption off. Honest devices never delete an "off" keyring.
- While the account has a vault, a pulled keyring's `seq` only becomes the `base` of the next keyring push (`keyringBase`); the window of plaintext records a device still accepts (below `keyringSeq`) does not move. A device without the key still refuses a vault whose epoch is below the one it stored.
- **Turning on**: as in [Switching Rules](#switching-rules), with `createVault` instead of a keyring: the device creates the vault (`POST /api/auth/vault`), stores the DEK, and rewrites every record. `REAUTH_REQUIRED` asks the user to sign in again first.
- **Turning off**: the device keeps the keyring saying off for its `kid` (`keyringOff`) in `state` (`off`), removes the vault (`POST /api/auth/vault/disable`, with the proof), pushes that keyring, and rewrites every record in plaintext. If the answer to the removal is lost, the next sync finds no vault and finishes turning off from `off`.
- **Changing the passphrase**, **a new recovery key**, **a new security key**, **removing a slot**: `changeVault` and `PATCH /api/auth/vault`. The last slot cannot be removed. A conflict (`VAULT_CONFLICT`, another device changed the vault) reads the vault again and asks the user to retry.
- **Recovery**: "Use recovery key" opens a recovery slot and then sets a new passphrase.
- The settings page lists every slot with its label, kind and last use, offers "Make a new recovery key", "Add security key" (where the browser can), "Change passphrase" (or "Add passphrase" when the vault has none), and removing any slot, the passphrase too, while another remains, and warns while only one slot is left. Adding and removing rewraps the same DEK, so no record is encrypted again. Without a passphrase slot, the unlock screen offers a security key or the recovery key (which sets a new passphrase).

### Security Keys

A hardware security key or a passkey unlocks the vault through the WebAuthn PRF extension (CTAP2 `hmac-secret` underneath; [rsauth ADR-012](https://github.com/host39/rsauth/blob/main/docs/adr/012-vault-security-keys.md)). The key returns a 32-byte secret for the slot's salt, and the slot wraps the DEK under a key derived from it. `rsauth::vault::prf` builds every option and reads every credential (`securityKeyOptions`, `evaluationOptions`, `unlockOptions`, `readCreated`, `unlockSecurityKey` in `@taskies/wasm/crypto`); `apps/web/src/sync/webauthn.ts` only calls `navigator.credentials`.

- **Relying party id: the page's hostname** (`location.hostname`). A browser lets a page use only credentials of its own site, and vault keys are never verified by a server, so they need neither the server's `AUTH_WEBAUTHN_RP_ID` nor its sign-in settings. Each slot stores its `rpId`, sealed with the vault: a page offers only slots bound to its hostname (or bound to none, from older clients), and a server cannot move a slot to another one unnoticed. The same key used from two hostnames of a server is two credentials and two slots. A page on an IP address cannot use keys (WebAuthn needs a domain name or `localhost`).
- **Adding** (unlocked, in Settings): a name, then two touches. The first makes a vault-only credential (user verification required, so a lost key needs its PIN or fingerprint too; the user handle is a hash of the vault's `kid`, never a sign-in passkey's), asking for PRF on a new random salt; a key without PRF is refused at once (`NoPrf`: "This key can't unlock encryption. Try another key or a passkey."). The second evaluates the salt again, and the slot is sent (`changeVault`, `PATCH /api/auth/vault`) only after that output opens it, since some authenticators give another output after creation. A platform that gives no output at creation wraps with the second touch's output.
- **Unlocking**: "Use security key" on the unlock screen, shown when the vault has a slot for this hostname. One touch of any such key opens its slot (`unlockOptions` names every credential with its own salt), with the same seal and rollback checks as a passphrase; the slot's last use is recorded.
- **Removing**: like a recovery key, from the slot list; the last slot stays.
- **The output never leaves the device.** The vault's routes take only the wrapped slot; no credential is sent anywhere (`withoutPrf` strips one if a later flow must post it), nothing logs one, and the DEK it opens is cached as after a passphrase unlock.
- **Where it is offered**: browsers with WebAuthn, unless `PublicKeyCredential.getClientCapabilities()` reports no `extension:prf`; a browser that cannot tell is tried, and a key without PRF is refused then. The Tauri apps (WebKitGTK on Linux, the Android web view) hide it: their web views lack WebAuthn. Native PRF (CTAP2 over HID on the desktop, Android Credential Manager) is a later step. `taskies-mcp` does not use security key slots.

## Formats

All binary values are base64url without padding. Associated data (AAD) is a list of fields, each written as a 4-byte big-endian length and its bytes, after a fixed label that names the purpose and version.

### Keyring

One record of kind `keyring`, id `keyring`, synced like the others but not encrypted (it holds what a device needs to unlock). The server checks its shape and never its contents.

```json
{
  "id": "keyring",
  "v": 1,
  "enabled": true,
  "kid": "3q2-7wAAAAAAAAAAAAAAAA",
  "passphrase": {
    "kdf": { "alg": "argon2id", "m": 65536, "t": 10, "p": 1, "salt": "..." },
    "nonce": "...",
    "ct": "..."
  },
  "recovery": { "nonce": "...", "ct": "..." },
  "seal": { "nonce": "...", "tag": "..." },
  "updatedAt": 1796376600000
}
```

| Field | Meaning |
| --- | --- |
| `v` | Format version, `1` |
| `enabled` | E2EE on or off for the account |
| `kid` | Key id of the DEK (16 random bytes) |
| `passphrase` | The DEK wrapped under the passphrase key. AAD: `taskies/wrap/passphrase/v1`, `kid`, `alg`, `m`, `t`, `p`, `salt` |
| `recovery` | The DEK wrapped under the recovery key. AAD: `taskies/wrap/recovery/v1`, `kid` |
| `seal` | A Poly1305 tag made with the DEK over every other field (XChaCha20-Poly1305 with an empty message). AAD: `taskies/keyring/v1`, `v`, `enabled`, `kid`, `updatedAt`, then the wraps' fields |
| `updatedAt` | When the keyring last changed, in milliseconds |

When `enabled` is `false` the wraps are left out and the seal is kept: only a device that holds the DEK can turn E2EE off. A device that holds the DEK checks the seal of every keyring it pulls with the same `kid`, and stops syncing the account with an error when it does not verify. Every pulled keyring must also have the exact shape above (a boolean `enabled`, no unknown fields), or the device stops the same way. A change to the keyring (`rewrap`, `disable`) always gets an `updatedAt` later than the keyring it changes, even with a clock that is behind, so a device ignores a keyring of its key that is older than the one it knows (a rollback, or the server's copy of a change it has not pushed yet).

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

- **Key vault.** While a user has a key vault (see [Key Vault](#key-vault)), the vault decides what is accepted: encryption is on with the vault's `kid`, whatever the keyring says; a keyring change is rejected as `invalid` ("This account's encryption keys moved to its vault: update the app to change them."), and the keyring's deletion is accepted, which it is not without a vault. The API reads the vault before each sync request's transaction. The rules below about the keyring apply while the account has no vault.
- `keyring` is a record kind of the sync API ([sync.md](./sync.md)). Its data must have the [keyring](#keyring) shape: `v` 1, a 16-byte `kid`, a seal, and, when enabled, both wraps with Argon2id parameters in the allowed range. The server cannot check the seal or the wraps.
- A content record whose `data` has an `e2ee` field must be a well-formed envelope (no other fields, base64url values, a 24-byte nonce, `size` for attachments and only for them); the server skips the domain checks for it.
- The user's keyring decides what is accepted. In each sync request the keyring change, if any, is applied first, so a device can push the keyring and the re-encrypted records in one request.
  - Keyring `enabled: true`: plaintext content is rejected with reason `invalid` and the message "End-to-end encryption is on for this account: update the app and unlock encryption to sync this change." This stops a device that does not know about E2EE yet, or has not seen the keyring, from writing plaintext.
  - Keyring missing or `enabled: false`: envelopes are rejected with reason `invalid` ("End-to-end encryption is off for this account."), so the server never mixes ciphertext into an account that devices treat as plaintext.
  - Keyring `enabled: true`: an envelope must carry the keyring's `kid`, or it is rejected with reason `invalid` ("This record is encrypted with another key ..."), so records of two keys never mix.
  - A pushed keyring must keep the `kid` of a stored keyring that is enabled, whatever its `enabled`, or it is rejected as a `conflict` with the stored keyring as `current`. Only turning encryption off (with the same `kid`) and on again makes a new key, so two devices that turn encryption on at once, or a device that missed a newer keyring, cannot replace the key and strand what it encrypted.
  - Deletions are always accepted.
- Attachment files: an envelope's `size` must be more than 44 bytes (the overhead of an encrypted file) and at most 25 MiB plus 44 bytes. For an envelope the upload checks the envelope's `size`, that the bytes start with `TKE1` (so no plaintext file lands next to an encrypted record), and the `X-Content-SHA256` header when sent; downloads go out as `application/octet-stream` named after the attachment id.

## Client Rules

- The keyring is not a store kind: the Taskies adapter keeps the last keyring it saw in the account's `state` (`keyring`, `keyringSeq`), with `cursor`, the vault's `kid` and epoch (`vault`, `vaultEpoch`), and `drop` while the keyring record is to be deleted (see [Moving From the Keyring](#moving-from-the-keyring)). The engine keeps the last vault header it read in memory, for the settings page.
- The DEK and its `kid` are cached in the `secrets` store under `e2ee:` plus the account id after unlock, next to the session token, and are removed with the account. Signing out keeps them, as signing in again needs no passphrase.
- Pull first: while the keyring it knows is off, a run with changes to push pulls before it pushes, so a device learns that another one turned encryption on before it sends anything readable (the server would refuse such a push, but would have seen it). A pulled change that the push then replaces is dropped, so the newer local edit stays.
- Push: with the keyring enabled, the adapter encrypts every outgoing record. A device whose keyring is enabled but which has no DEK for its `kid` is **locked**: it pushes nothing, stores nothing it pulls, and shows "Locked: enter your encryption passphrase". It never pushes plaintext. It only reads ahead for a newer keyring, so it follows when encryption is turned off on another device.
- Turning encryption on starts with a sync and is refused when the account already has a vault or an enabled keyring, so a device that missed it cannot replace the key and strand what was encrypted.
- Pull: records are decrypted before they reach the store. The adapter applies a pulled keyring before the records of the same page. When it meets a record it cannot decrypt because the keyring changed to a key the device lacks, it stops right before that record (the cursor stays there) and locks. An encrypted record can come before its keyring (a rewrapped keyring gets a newer `seq` than the records): a device that has not seen a keyring yet, or meets a record of a `kid` other than its keyring's, then reads ahead, without storing anything, until it finds the keyring. If that keyring has a key the device lacks, it locks; records of a key it still does not know are leftovers and are skipped with a warning, so they never lock a device that holds the current key. A record that fails to decrypt with the right key (damaged or changed on the server) is skipped with a warning. While the keyring is enabled, a plaintext record is ignored with a warning unless its `seq` is above the cursor of the request and at most the keyring's `seq`: an honest server refuses plaintext while encryption is on and only sends what is newer than the cursor, so the only plaintext it can still hold is older than the keyring and not rewritten yet. Seeing the same keyring again does not move the keyring's `seq` the device keeps.
- A change the server refused as `invalid` in a run that also brought a new keyring stays in the outbox and goes out again, in the new form, on the next run.
- A rewrite is done only when every rewritten record was accepted and every file was rewritten; a record refused in the meantime (a conflict with another device's edit) is rewritten again on the next run, so no plaintext stays behind.
- Attachments: files are encrypted right before upload and decrypted right after download; a decrypted file whose SHA-256 differs from its record is refused.

## Switching Rules

From the issue #5 decision: E2EE and third-party sync are mutually exclusive.

- **Turning E2EE on** is refused while any CalDAV account exists on the device: "Remove the CalDAV account first (its projects can stay on this device as local projects)." The settings page offers that removal. Then:
  1. The user picks a passphrase (twice).
  2. The device makes the DEK, `kid`, both wraps and the seal, and shows the recovery key once. The user must tick "I saved my recovery key" (and may copy or download it) before going on. Nothing is stored or sent before that.
  3. The device stores the DEK, pushes the keyring, and rewrites every record of the account: it reads every live record on the server from the start and pushes each one back encrypted (local changes still waiting go out encrypted as well), then re-uploads attachment files encrypted.
- **Adding a CalDAV account** is refused while any Taskies account on the device has E2EE on: "End-to-end encryption is on for (account name). CalDAV apps cannot read encrypted data: turn encryption off for that account first (Settings, Accounts)." For the same reason, while it is on, "Add task lists" is refused and new projects and "Move to account" do not offer CalDAV accounts, so no project moves from an encrypted account to a CalDAV server.
- **Turning E2EE off** needs a typed confirmation (the account name) in a dialog that says every record will be stored readable on the server again. The device must be unlocked; it pushes the keyring with `enabled: false` (sealed with the DEK), rewrites every record and file in plaintext, and keeps the DEK so it can still read stragglers.
- **Changing the passphrase**: unlock state required; rewrap the DEK under the new passphrase, keep the recovery wrap, push the keyring. The data is not re-encrypted. If the old passphrase may be known to someone who also has the server's data, turn E2EE off and on again to get a new DEK.
- **Recovery**: in the unlock dialog, "Use recovery key" takes the recovery key and a new passphrase, unwraps the DEK with the recovery key, and rewraps it under the new passphrase.
- Other devices see the new keyring on their next sync: a device with the DEK for the same `kid` keeps going; one without it locks until the user enters the passphrase there.

A rewrite takes as many sync requests as there are records divided by 500, plus one upload per attachment file. Another device that syncs during a rewrite may briefly fail to open an attachment file whose record already changed form; it gets it on a later try.

## Recovery and Loss

| Lost | Result |
| --- | --- |
| Passphrase | Unlock with the recovery key and set a new passphrase |
| A security key | Remove its slot from another unlocked device; the passphrase and recovery key keep working |
| Recovery key | Nothing, while the passphrase is known; turning E2EE off and on makes a new one |
| Both | The data on the server cannot be decrypted by anyone. Devices that are still unlocked keep their plaintext copy: turn E2EE off there (or export a backup) |
| The device's cached key | Unlock again with the passphrase |

## Limits

- **Trust on first use.** A device that has never held the DEK cannot tell a genuine keyring from one the server made up, or "E2EE off" from the truth. The settings page shows the state of each account, so the user can notice.
- **Rollback and deletion.** A malicious server can serve an older version of a record, hide a record, or mark it deleted. E2EE protects what records say, not which version a device gets.
- **Old app versions.** A version of the app from before E2EE would store envelopes as broken records. The server's rejection of plaintext keeps such a device from leaking data, but users should update every device before turning E2EE on.
- **Metadata.** See [What the Server Sees](#what-the-server-sees).
- **Devices catching up.** The plaintext rule above cannot tell a genuine leftover from a record the server makes up for a device whose cursor is still below the keyring's `seq` (one that was away while encryption was turned on). Such a record would be stored on that device: the server could add a record there, though it still cannot read or change an encrypted one.
- **CalDAV on another device.** The either-or rule is checked when encryption is turned on and when a CalDAV account is added, on the device that does it. A device that already has a CalDAV account and learns from the server that another device turned encryption on keeps both; its CalDAV projects never reach the Taskies account, so nothing crosses over, but the settings page should be used to remove one of them.
- **Off, on and off again while a device was away.** A device that holds the key of an enabled keyring refuses a keyring that turns encryption off under another key id, since only that could be a server's downgrade. After such a sequence it stops with an error; removing the account on that device and adding it again fixes it.
- **Devices without the key.** A device that has never held the vault's key cannot tell a hidden vault from encryption turned off, as with the keyring (trust on first use).
- **Vault read outside the sync transaction.** The server reads the vault before each sync request's transaction, so a push that races the creation of a vault can still store plaintext; the device that turns encryption on rewrites every record afterwards.
- **The proof of key possession does not change** while the key stays the same (rsauth ADR-007): anyone who copies one change or removal request can replay its proof. The apps never log these bodies; turning encryption off and on again makes a new key.
- **Security keys and the served code.** The web app comes from the server, so a server that turns hostile could ship code that reads a key's PRF output. The rules above protect against a curious or compromised API and its logs, not against the origin that serves the app (rsauth ADR-012).
- **No key rotation without a rewrite.** Turning E2EE off and on again is the way to get a new DEK.

## Server Backups

Server backups ([backup.md](./backup.md#server-backups)) copy an encrypted account's records and files as the server has them: envelopes and encrypted files, which the server cannot read, in a `sealed` collection of the backup file. The operator's backup key encrypts the file around them, so the operator can open the file but still sees only ciphertext. A restore needs no key of the user's: the server writes the envelopes back as they were. Each backup records the account's key id (`kid`) when it was taken; when the passphrase or key changed since, the restore preview warns that the records may not open with the current key. The preview shows only counts per record kind and sizes, which the server sees anyway ([What the Server Sees](#what-the-server-sees)).

## Code Map

| Path | Role |
| --- | --- |
| `packages/crypto` (`taskies-crypto`) | The formats and the cryptography: keyring, wraps, envelopes, blobs, recovery key. Pure Rust on RustCrypto's `chacha20poly1305` and `argon2`, randomness passed in, builds for wasm32 |
| `packages/wasm/crypto` | Bindings to it, a module of its own loaded on demand: `@taskies/wasm/crypto` (`ts/crypto.ts`), with randomness from `crypto.getRandomValues` |
| `packages/core` (`domains/sync`) | Structural checks of keyrings and envelopes, the keyring rule of each sync request |
| `apps/web/src/sync/vault.ts` | The vault routes (`GET`, `POST`, `PATCH /api/auth/vault`, `POST /api/auth/vault/disable`, a slot's last use) and their error codes |
| `apps/web/src/sync/taskies.ts` | Each run: read and check the vault, the trust-after-vault rule, encrypt on push, decrypt on pull, lock, rewrite, move the keyring (`moveKeyring`), delete it after a change of secrets |
| `apps/web/src/sync/engine.ts` | Enable (`createVault`), disable (`disableVault`, `keyringOff`), change passphrase, new recovery key, remove a slot (`changeVault`), unlock and recover (`unlockPassphrase`, `unlockRecovery`, rewrapping legacy slots), add and unlock with a security key (`addKey`, `unlockKey`); the keyring functions for accounts without a vault |
| `apps/web/src/sync/webauthn.ts` | The browser's WebAuthn calls for security keys, the relying party id, and whether this device offers keys |
| `apps/web/src/components/Accounts` | The "End-to-end encryption" section, its slot list and its dialogs |
