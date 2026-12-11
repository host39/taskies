// Typed entry point to end-to-end encryption compiled to WebAssembly (`docs/e2ee.md`), and to the
// OPAQUE client of password sign-in (`opaqueLogin`, `opaqueRegistration`, `docs/sync.md`). It is a
// module of its own, separate from the domain in `index.ts`: Argon2 and the cipher are only
// needed by Taskies accounts. Call `loadCrypto()` before any other function;
// every function after that is synchronous (deriving a key from a passphrase takes about a
// second, so call those off the input handler and show progress).
//
// Keys travel as base64url strings. Failures throw an `Error` whose `name` says what went wrong
// (`CryptoErrorName`) and whose message can be shown to the user.

import type { Envelope } from "#generated/Envelope";
import type { Keyring } from "#generated/Keyring";
import type { Seal } from "#generated/Seal";
import init, * as wasm from "#pkg/taskies_crypto_wasm.js";

export type { Envelope, Keyring, Seal };

/** What `loadCrypto` accepts: nothing in the browser, or the module's bytes in tests. */
export type CryptoSource = Parameters<typeof init>[0];

/** The `name` of a thrown error. */
export type CryptoErrorName = "Damaged" | "OtherKey" | "Forged" | "Invalid";

let loading: Promise<unknown> | undefined;

export function loadCrypto(source?: CryptoSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

/** True when `error` is a crypto failure with that name. */
export function isCryptoError(error: unknown, name: CryptoErrorName): boolean {
  return error instanceof Error && error.name === name;
}

/** Passphrases are compared as Unicode NFC, so every device types the same bytes. */
function normal(passphrase: string): string {
  return passphrase.normalize("NFC");
}

/** Throws `Invalid` when a keyring does not have the expected shape. */
export function checkKeyring(keyring: Keyring): void {
  wasm.checkKeyring(keyring);
}

/** True when the keyring's seal verifies with the data key. */
export function verifyKeyring(keyring: Keyring, key: string): boolean {
  return wasm.verifyKeyring(keyring, key);
}

/** True when a record's data is an envelope. */
export function isEnvelope(data: unknown): data is Envelope {
  return typeof data === "object" && data !== null && wasm.isEnvelope(data);
}

/** Encrypts a record's data; attachments pass the encrypted file's `size`. */
export function sealRecord(
  key: string,
  kid: string,
  kind: string,
  id: string,
  data: unknown,
  size?: number
): Envelope {
  return wasm.sealRecord(key, kid, kind, id, data, size);
}

/** Decrypts a record's envelope. */
export function openRecord(
  key: string,
  kid: string,
  kind: string,
  id: string,
  envelope: Envelope
): unknown {
  return wasm.openRecord(key, kid, kind, id, envelope);
}

/** The size of a file once encrypted. */
export function sealedSize(size: number): number {
  return wasm.sealedSize(size);
}

export function sealFile(key: string, kid: string, id: string, bytes: Uint8Array): Uint8Array {
  return wasm.sealFile(key, kid, id, bytes);
}

export function openFile(key: string, kid: string, id: string, bytes: Uint8Array): Uint8Array {
  return wasm.openFile(key, kid, id, bytes);
}

/** The shortest passphrase, in characters. */
export function passphraseMin(): number {
  return wasm.passphraseMin();
}

// The account's key vault (rsauth ADR-007, `docs/e2ee.md`): the routes' JSON shapes, as rsauth's
// client library reads and writes them.

/** The data key as the app caches it. */
export type VaultKeys = { kid: string; key: string };

export type VaultSlotKind = "passphrase" | "recovery_key" | "security_key" | "password";

/** Argon2id parameters and salt of a passphrase slot. */
export type VaultKdf = { alg: string; m: number; t: number; p: number; salt: string };

export type VaultSlot = {
  id: string;
  kind: VaultSlotKind;
  scheme: string;
  label: string;
  wrap: string;
  kdf?: VaultKdf;
  prfSalt?: string;
  credentialId?: string;
  /** The WebAuthn relying party id a security key slot is bound to; sealed. */
  rpId?: string;
  /** The HKDF salt of a password slot (rsauth ADR-016); sealed. */
  salt?: string;
  /**
   * Only in the server's answers: the server's hint that a password slot no longer opens with
   * the account's password (changed or reset since). Not sealed: the unwrap decides.
   */
  stale?: boolean;
  /** Only in the server's answers. */
  lastUsedAt?: string | null;
};

/** `GET /auth/vault` (`data`); timestamps are ignored by the checks. */
export type VaultHeader = {
  /** The vault's scheme (`rsauth/v1`), sealed. */
  scheme: string;
  kid: string;
  epoch: number;
  verifier: string;
  seal: string;
  slots: VaultSlot[];
};

/** The `POST /auth/vault` body. */
export type NewVault = {
  /** The vault's scheme (`rsauth/v1`), sealed. */
  scheme: string;
  kid: string;
  verifier: string;
  seal: string;
  slots: VaultSlot[];
  /** The start epoch the seal covers; left out when 1. */
  epoch?: number;
};

/** The `PATCH /auth/vault` body. Holds the proof: keep it out of logs. */
export type VaultChange = {
  epoch: number;
  proof: string;
  seal: string;
  add: VaultSlot[];
  replace: VaultSlot[];
  remove: string[];
};

/** The `POST /auth/vault/disable` body. Holds the proof: keep it out of logs. */
export type VaultDisable = { epoch: number; proof: string };

/** What `changeVault` changes. */
export type VaultEdit = {
  /** A new passphrase: replaces the passphrase slot, or adds one. */
  passphrase?: string;
  /** Adds a new recovery key, returned once as `recovery`. */
  newRecovery?: boolean;
  /** Adds a security key slot, confirmed with a fresh assertion before it is sent. */
  securityKey?: NewSecurityKey;
  /** Slot ids to remove. */
  remove?: string[];
};

/** Extra `name`s of vault failures, next to `CryptoErrorName`. */
export type VaultErrorName =
  | "WrongSecret"
  | "WeakPassphrase"
  | "RecoveryTypo"
  | "Rollback"
  | "UnknownScheme"
  | "UnknownVaultScheme"
  | "UnknownAlgorithm"
  | "MissingSlot"
  | "NoPrf"
  | "StalePassword"
  | "OnlyPassword";

/** True when `error` is a vault failure with that name. */
export function isVaultError(error: unknown, name: VaultErrorName | CryptoErrorName): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * Turns encryption on: a new key, the vault to create sealed for `start` (the server's
 * `GET /auth/vault/next`), and the recovery key to show once.
 */
export function createVault(
  passphrase: string,
  start: number
): {
  vault: NewVault;
  keys: VaultKeys;
  recovery: string;
} {
  return wasm.createVault(normal(passphrase), start);
}

/** What unlocked: the key, and the slot that opened. */
export type Unlocked = { keys: VaultKeys; slot: string };

/**
 * The key from the passphrase (about a second of work). `seen` is the highest vault epoch this
 * device stored for the account (`null` on a first read); an older header throws `Rollback`.
 */
export function unlockPassphrase(
  header: VaultHeader,
  passphrase: string,
  seen: number | null
): Unlocked {
  return wasm.unlockPassphrase(header, normal(passphrase), seen ?? undefined);
}

/** The key from a recovery key (typos are caught by its checksum); `seen` as above. */
export function unlockRecovery(
  header: VaultHeader,
  recovery: string,
  seen: number | null
): Unlocked {
  return wasm.unlockRecovery(header, recovery, seen ?? undefined);
}

// The sign-in password as a way to unlock (rsauth ADR-016): a slot wrapped under a key from
// OPAQUE's export key, which every password sign-in and new password gives this device and never
// the server. The export key crosses as bytes; each call below zeroes the array it was given.

/** The vault's password slot, if it has one. */
export function passwordSlot(header: VaultHeader): VaultSlot | undefined {
  return header.slots.find((slot) => slot.kind === "password");
}

/**
 * The key from the export key of the sign-in that just finished; `seen` as for
 * `unlockPassphrase`. Zeroes `exportKey`. Throws `MissingSlot` without a password slot and
 * `StalePassword` when the slot was made with an earlier password (changed or reset since).
 */
export function unlockPassword(
  header: VaultHeader,
  exportKey: Uint8Array,
  seen: number | null
): Unlocked {
  return wasm.unlockPassword(header, exportKey, seen ?? undefined);
}

/**
 * A sealed change that wraps the key under the password slot of `exportKey`: it replaces the
 * vault's password slot (same id and label) or adds one. Zeroes `exportKey`. A vault of password
 * slots only is refused (`Invalid`), as a password reset would strand it.
 */
export function wrapPassword(
  header: VaultHeader,
  keys: VaultKeys,
  exportKey: Uint8Array,
  seen: number | null
): { change: VaultChange; header: VaultHeader } {
  return wasm.passwordSlot(header, keys, exportKey, seen ?? undefined);
}

/** Throws `Forged` or `Rollback` unless the header is sealed with the key and not older than `seen`. */
export function checkVault(header: VaultHeader, keys: VaultKeys, seen: number): void {
  wasm.checkVault(header, keys, seen);
}

/** A sealed change of the vault's slots, and the header the server will store. */
export function changeVault(
  header: VaultHeader,
  keys: VaultKeys,
  edit: VaultEdit,
  seen: number | null
): { change: VaultChange; header: VaultHeader; recovery?: string } {
  const normalized = edit.passphrase ? { ...edit, passphrase: normal(edit.passphrase) } : edit;
  return wasm.changeVault(header, keys, normalized, seen ?? undefined);
}

/** The request that removes the vault; `seen` as for `unlockPassphrase`. */
export function disableVault(
  header: VaultHeader,
  keys: VaultKeys,
  seen: number | null
): VaultDisable {
  return wasm.disableVault(header, keys, seen ?? undefined);
}

/** The keyring record saying "off" for the key, pushed after the vault is removed. */
export function keyringOff(keys: VaultKeys, now: number): Keyring {
  return wasm.keyringOff(keys, now);
}

// Security keys and passkeys as vault slots, through the WebAuthn PRF extension (rsauth ADR-012,
// `docs/e2ee.md`, "Security Keys"). Options and credentials cross as WebAuthn JSON (base64url);
// the PRF output in a credential is the slot's secret: read it here, never send or log it.

/** The PRF result of a credential, base64url. */
export type PrfResults = { enabled?: boolean; results?: { first: string } };

/** What this module reads of `credential.toJSON()`: id, type, and extension results. */
export type CredentialJson = {
  id: string;
  rawId: string;
  type: string;
  clientExtensionResults?: { prf?: PrfResults; credProps?: { rk?: boolean } };
};

/** Bytes as a browser returns them. */
type Binary = ArrayBuffer | ArrayBufferView;

/** The parts of a `PublicKeyCredential` this module reads. */
export type CredentialObject = {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  getClientExtensionResults(): {
    prf?: { enabled?: boolean; results?: { first: Binary } };
    credProps?: { rk?: boolean };
  };
};

/** A credential descriptor, id base64url. */
export type CredentialDescriptor = { type: "public-key"; id: string };

/** `PublicKeyCredentialCreationOptionsJSON` of a vault-only credential. */
export type CreationOptionsJson = {
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  timeout: number;
  excludeCredentials: CredentialDescriptor[];
  authenticatorSelection: {
    authenticatorAttachment?: string;
    residentKey: string;
    requireResidentKey: boolean;
    userVerification: string;
  };
  hints?: string[];
  attestation: string;
  extensions: { credProps: boolean; prf: { eval: { first: string } } };
};

/** `PublicKeyCredentialRequestOptionsJSON` of a vault assertion. */
export type RequestOptionsJson = {
  challenge: string;
  timeout: number;
  rpId: string;
  allowCredentials: CredentialDescriptor[];
  userVerification: string;
  extensions: { prf: { evalByCredential: Record<string, { first: string }> } };
};

/** What a new security key needs: the browser's credential and a fresh assertion of it. */
export type NewSecurityKey = {
  label: string;
  rpId: string;
  /** The salt `securityKeyOptions` returned. */
  salt: string;
  created: CredentialJson;
  asserted: CredentialJson;
};

/** What the browser shows for a new key; `account` is stable per vault (only its hash leaves). */
export type KeySetup = {
  rpId: string;
  rpName: string;
  account: string;
  name: string;
  display?: string;
};

function base64url(bytes: Binary): string {
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let text = "";
  for (const byte of view) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The JSON of a `PublicKeyCredential` this module reads, with the PRF result read through
 * `getClientExtensionResults()` (some browsers leave it out of `toJSON()`). It holds the PRF
 * output: keep it on the device.
 */
export function credentialJson(credential: CredentialObject): CredentialJson {
  const results = credential.getClientExtensionResults();
  const prf = results.prf;
  const extensions: NonNullable<CredentialJson["clientExtensionResults"]> = {};
  if (prf) {
    extensions.prf = {
      ...(prf.enabled === undefined ? {} : { enabled: prf.enabled }),
      ...(prf.results ? { results: { first: base64url(prf.results.first) } } : {}),
    };
  }
  if (results.credProps) extensions.credProps = { rk: results.credProps.rk };
  return {
    id: credential.id,
    rawId: base64url(credential.rawId),
    type: credential.type,
    clientExtensionResults: extensions,
  };
}

/** True when `value` can be a vault slot's relying party id (a domain with a dot, or localhost). */
export function isRpId(value: string): boolean {
  return wasm.isRpId(value);
}

/** The security key slots of `header` a client at `rpId` can offer: those bound to `rpId`. */
export function usableKeys(header: VaultHeader, rpId: string): VaultSlot[] {
  return header.slots.filter((slot) => slot.kind === "security_key" && slot.rpId === rpId);
}

/** Creation options for a new vault-only credential, and its slot's salt. */
export function securityKeyOptions(
  header: VaultHeader,
  setup: KeySetup
): { options: CreationOptionsJson; salt: string } {
  return wasm.securityKeyOptions(header, setup);
}

/**
 * The id of a new credential, and whether it evaluated PRF at creation. Throws `NoPrf` when the
 * browser or the key has no PRF: refuse that key.
 */
export function readCreated(credential: CredentialJson): {
  credentialId: string;
  evaluated: boolean;
} {
  return wasm.readCreated(credential);
}

/** Request options that evaluate a new credential's salt, to confirm its slot before saving. */
export function evaluationOptions(
  rpId: string,
  credentialId: string,
  salt: string
): RequestOptionsJson {
  return wasm.evaluationOptions(rpId, credentialId, salt);
}

/** Request options that unlock with any of the vault's keys at `rpId`; `MissingSlot` if none. */
export function unlockOptions(header: VaultHeader, rpId: string): RequestOptionsJson {
  return wasm.unlockOptions(header, rpId);
}

/** The key from an assertion of `unlockOptions`; `seen` as for `unlockPassphrase`. */
export function unlockSecurityKey(
  header: VaultHeader,
  credential: CredentialJson,
  seen: number | null
): Unlocked {
  return wasm.unlockSecurityKey(header, credential, seen ?? undefined);
}

/** A credential's JSON without its PRF result, for anything that leaves the device. */
export function withoutPrf<T extends object>(credential: T): T {
  return wasm.withoutPrf(credential);
}

/** The `name` of a thrown OPAQUE failure. */
export type OpaqueErrorName = "WrongPassword" | "WeakPassword" | "Malformed" | "Failed";

/** True when `error` is an OPAQUE failure with that name. */
export function isOpaqueError(error: unknown, name: OpaqueErrorName): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * What an OPAQUE finish gives: the `message` for the server, and the operation's export key (64
 * bytes, rsauth ADR-016), which unlocks the vault's password slot. Keep the export key in memory
 * only, never log or store it, and zero it (`fill(0)`) once used.
 */
export type OpaqueFinished = { message: string; exportKey: Uint8Array };

/**
 * One OPAQUE operation of password sign-in (rsauth ADR-011): send `request` with the start, then
 * `finish` with the server's answer and send its `message` with the finish. The password stays
 * on the device. `finish` works once and releases the client state; call `free` instead when the
 * start fails.
 */
export type OpaqueClient = {
  readonly request: string;
  finish(response: string): OpaqueFinished;
  free(): void;
};

function client(state: wasm.OpaqueLogin | wasm.OpaqueRegistration, password: string): OpaqueClient {
  return {
    request: state.request,
    finish(response) {
      try {
        return state.finish(password, response);
      } finally {
        state.free();
      }
    },
    free: () => state.free(),
  };
}

/**
 * A sign-in: `request` is the `credentialRequest`, and `finish(credentialResponse)` gives the
 * `credentialFinalization` and the export key (about half a second of key stretching). `finish` throws
 * `WrongPassword` when the password does not open the account's record, or there is no account.
 */
export function opaqueLogin(password: string): OpaqueClient {
  return client(new wasm.OpaqueLogin(password), password);
}

/**
 * A sign-up or new password: `request` is the `registrationRequest`, and
 * `finish(registrationResponse)` gives the `registrationRecord` and the new password's export key. Throws `WeakPassword` unless the password has 12 to 256 bytes (the server
 * cannot check it).
 */
export function opaqueRegistration(password: string): OpaqueClient {
  return client(new wasm.OpaqueRegistration(password), password);
}

/**
 * The QR code of `text` (a new authenticator app's `otpauth://` setup link) as rows of modules,
 * `true` for dark, without the quiet zone. Drawn on the device, so the link's secret goes nowhere.
 * Throws `Invalid` for text too long for a QR code.
 */
export function qrCode(text: string): boolean[][] {
  const cells = wasm.qrModules(text);
  const side = Math.round(Math.sqrt(cells.length));
  return Array.from({ length: side }, (_, row) =>
    Array.from(cells.subarray(row * side, (row + 1) * side), (cell) => cell === 1)
  );
}
