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
