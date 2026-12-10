// Typed entry point to end-to-end encryption compiled to WebAssembly (`docs/e2ee.md`). It is a
// module of its own, separate from the domain in `index.ts`: Argon2 and the cipher are only
// needed by Taskies accounts with encryption on. Call `loadCrypto()` before any other function;
// every function after that is synchronous (deriving a key from a passphrase takes about a
// second, so call those off the input handler and show progress).
//
// Keys travel as base64url strings. Failures throw an `Error` whose `name` says what went wrong
// (`CryptoErrorName`) and whose message can be shown to the user.

import type { Envelope } from "#generated/Envelope";
import type { KdfParams } from "#generated/KdfParams";
import type { Keyring } from "#generated/Keyring";
import type { PassphraseWrap } from "#generated/PassphraseWrap";
import type { Seal } from "#generated/Seal";
import type { Wrap } from "#generated/Wrap";
import init, * as wasm from "#pkg/taskies_crypto_wasm.js";

export type { Envelope, KdfParams, Keyring, PassphraseWrap, Seal, Wrap };

/** What `loadCrypto` accepts: nothing in the browser, or the module's bytes in tests. */
export type CryptoSource = Parameters<typeof init>[0];

/** The `name` of a thrown error. */
export type CryptoErrorName =
  | "WrongPassphrase"
  | "WrongRecoveryKey"
  | "RecoveryTypo"
  | "WeakPassphrase"
  | "Damaged"
  | "OtherKey"
  | "Forged"
  | "Invalid";

/** A new keyring, its data key, and the recovery key to show the user once. */
export type CreatedKeyring = { keyring: Keyring; key: string; recovery: string };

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

/** Turns encryption on: a new data key, both wraps and the seal. */
export function createKeyring(passphrase: string, now: number): CreatedKeyring {
  return wasm.createKeyring(normal(passphrase), now);
}

/** Throws `Invalid` when a keyring does not have the expected shape. */
export function checkKeyring(keyring: Keyring): void {
  wasm.checkKeyring(keyring);
}

/** The data key from the passphrase (about a second of work). */
export function unlockKeyring(keyring: Keyring, passphrase: string): string {
  return wasm.unlockKeyring(keyring, normal(passphrase));
}

/** The data key from the recovery key (typos are caught by its checksum). */
export function recoverKeyring(keyring: Keyring, recovery: string): string {
  return wasm.recoverKeyring(keyring, recovery);
}

/** True when the keyring's seal verifies with the data key. */
export function verifyKeyring(keyring: Keyring, key: string): boolean {
  return wasm.verifyKeyring(keyring, key);
}

/** The keyring with the data key wrapped under a new passphrase. */
export function rewrapKeyring(
  keyring: Keyring,
  key: string,
  passphrase: string,
  now: number
): Keyring {
  return wasm.rewrapKeyring(keyring, key, normal(passphrase), now);
}

/** The keyring turned off, sealed with the data key. */
export function disableKeyring(keyring: Keyring, key: string, now: number): Keyring {
  return wasm.disableKeyring(keyring, key, now);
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

export type VaultSlotKind = "passphrase" | "recovery_key" | "security_key";

export type VaultSlot = {
  id: string;
  kind: VaultSlotKind;
  scheme: string;
  label: string;
  wrap: string;
  kdf?: KdfParams;
  prfSalt?: string;
  credentialId?: string;
  /** Only in the server's answers. */
  lastUsedAt?: string | null;
};

/** `GET /auth/vault` (`data`); timestamps are ignored by the checks. */
export type VaultHeader = {
  kid: string;
  epoch: number;
  verifier: string;
  seal: string;
  slots: VaultSlot[];
};

/** The `POST /auth/vault` body. */
export type NewVault = {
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
  /** Replaces a legacy recovery slot with a current one of the same recovery key. */
  rewrapRecovery?: { slot: string; recovery: string };
  /** Adds a new recovery key, returned once as `recovery`. */
  newRecovery?: boolean;
  /** Slot ids to remove. */
  remove?: string[];
};

/** Extra `name`s of vault failures, next to `CryptoErrorName`. */
export type VaultErrorName = "WrongSecret" | "Rollback" | "UnknownScheme" | "MissingSlot";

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

/** The vault that carries an enabled keyring's wraps, for the key that opens it, from `start`. */
export function moveKeyring(keyring: Keyring, keys: VaultKeys, start: number): NewVault {
  return wasm.moveKeyring(keyring, keys, start);
}

/** What unlocked: the key, the slot that opened, and whether it is a legacy (keyring) slot. */
export type Unlocked = { keys: VaultKeys; slot: string; legacy: boolean };

/**
 * The key from the passphrase (about a second of work). `seen` is the highest epoch this device
 * stored of this vault (`null` on a first read); an older header throws `Rollback`.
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
