// Typed entry point to end-to-end encryption compiled to WebAssembly (`docs/e2ee.md`), and to the
// OPAQUE client of password sign-in (`opaqueLogin`, `opaqueRegistration`, `docs/sync.md`). It is a
// module of its own, separate from the domain in `index.ts`: Argon2 and the cipher are only
// needed by Taskies accounts. Call `loadCrypto()` before any other function;
// every function after that is synchronous (deriving a key from a passphrase takes about a
// second, so call those off the input handler and show progress).
//
// Keys travel as base64url strings. Failures throw an `Error` whose `name` says what went wrong
// (`CryptoErrorName`) and whose message can be shown to the user.

import init, * as wasm from "#pkg/taskies_crypto_wasm.js";

/** A record's data once encrypted (rsauth ADR-023): the id of its key, and the ciphertext. */
export type Envelope = { kid: string; sealed: string };

/** A record of a shared list once encrypted: `shared` for its members, `own` for its owner. */
export type SharedEnvelope = { list: string; group: string; shared: Envelope; own?: Envelope };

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

/** True when a record's data claims to be an envelope. */
export function isEnvelope(data: unknown): data is Envelope {
  return typeof data === "object" && data !== null && wasm.isEnvelope(data);
}

/** Generates a key to keep inside an encrypted attachment record. */
export function newFileKey(): string {
  return wasm.newFileKey();
}

/** Reads the key inside an opened attachment record for the streaming file functions. */
export function importFileKey(text: string): VaultKeys {
  return wasm.importFileKey(text);
}

/** Encrypts a record's data. */
export function sealRecord(keys: VaultKeys, kind: string, id: string, data: unknown): Envelope {
  return wasm.sealRecord(keys, kind, id, data);
}

/** Decrypts a record's envelope; `OtherKey` when `keys` did not encrypt it. */
export function openRecord(keys: VaultKeys, kind: string, id: string, envelope: Envelope): unknown {
  return wasm.openRecord(keys, kind, id, envelope);
}

/**
 * The keys that `keys` replaced, newest first: records and files that were not encrypted again
 * yet still open with them.
 */
export function olderKeys(keys: VaultKeys, retired: RetiredKey[]): VaultKeys[] {
  return wasm.olderKeys(keys, retired);
}

/** True when a record's data claims to be encrypted for the members of a shared list. */
export function isShared(data: unknown): data is SharedEnvelope {
  return typeof data === "object" && data !== null && wasm.isShared(data);
}

/** Encrypts one part of a shared list's record: `shared` with the group's key, `own` with the account's. */
export function sealPart(
  keys: VaultKeys,
  part: "shared" | "own",
  kind: string,
  id: string,
  data: unknown
): Envelope {
  return wasm.sealPart(keys, part, kind, id, data);
}

/** Decrypts one part of a shared list's record. */
export function openPart(
  keys: VaultKeys,
  part: "shared" | "own",
  kind: string,
  id: string,
  envelope: Envelope
): unknown {
  return wasm.openPart(keys, part, kind, id, envelope);
}

// Sharing between encrypted accounts (rsauth ADR-024, `docs/e2ee.md`, "Shared Lists"). An
// identity (the account's sharing key), `Trust` and `Group` are secrets: keep them in memory.

/** An account's public key, as the server hands it out. */
export type PublicKey = { scheme: string; encryption: string; signing: string };

/** What the account knows about others: accepted keys, and the last header of each group. */
export type Trust = { groups?: Record<string, { epoch: number }> } & Record<string, unknown>;

/** `GET /auth/sharing`: the sealed sharing key and trust. */
export type SharingState = {
  revision: number;
  kid: string;
  publicKey: PublicKey;
  sealed: string;
  trust: string;
};

export type SharingUpdate = SharingState & { proof: string };

export type GroupMember = {
  account: string;
  fingerprint: string;
  signing: string;
  manager: boolean;
};

/** An open group: its keys, and who is in it as its managers signed it. */
export type Group = {
  header: { group: string; epoch: number; kid: string; members: GroupMember[] };
  past: { kid: string; nextKid: string; wrap: string }[];
  /** Who is in it now; a member of the header who left is not. */
  members: string[];
} & Record<string, unknown>;

/** `GET /auth/sharing/groups/{id}`. */
export type GroupState = Record<string, unknown>;

/** The body that creates or changes a group. */
export type GroupChange = Record<string, unknown>;

/** Somebody who should be in a group, with the key this account accepted. */
export type Seat = { account: string; key: PublicKey; manager: boolean };

/** What is known about a person's key. */
export type Familiarity = "new" | "accepted" | "verified" | "changed";

export type ChangedGroup = { group: Group; change: GroupChange; trust: Trust };

/** A new sharing key for the account with the server's id `account`. */
export function generateIdentity(account: string): string {
  return wasm.generateIdentity(account);
}

export function publicKey(identity: string): PublicKey {
  return wasm.publicKey(identity);
}

/** The six groups of five digits two people compare. */
export function keyCode(account: string, key: PublicKey): string {
  return wasm.keyCode(account, key);
}

/** The body that saves a sharing key and trust over `revision` (0 for the first time). */
export function saveSharing(
  identity: string,
  keys: VaultKeys,
  trust: Trust,
  revision: number
): SharingUpdate {
  return wasm.saveSharing(identity, keys, trust, revision);
}

/** Who can open an account: the server too, or only the person's devices. */
export type Access = "server" | "only_my_devices";

/**
 * Opens the saved sharing key; `Rollback` below the revision `seen`, which counts only while only
 * the person's devices can open the account.
 */
export function openSharing(
  state: SharingState,
  keys: VaultKeys,
  account: string,
  seen: number,
  access: Access
): { identity: string; trust: Trust } {
  return wasm.openSharing(state, keys, account, seen, access);
}

/** A new sharing key in place of `identity`, which `trust` keeps for its groups. */
export function replaceIdentity(
  trust: Trust,
  identity: string
): { identity: string; trust: Trust } {
  return wasm.replaceIdentity(trust, identity);
}

export function familiarity(trust: Trust, account: string, key: PublicKey): Familiarity {
  return wasm.familiarity(trust, account, key) as Familiarity;
}

/** `trust` with `key` accepted as `account`'s; `verified` when the person compared the code. */
export function acceptKey(trust: Trust, account: string, key: PublicKey, verified: boolean): Trust {
  return wasm.acceptKey(trust, account, key, verified);
}

/** A new group with this account alone in it, proven with the account's `keys`. */
export function createGroup(
  identity: string,
  keys: VaultKeys,
  trust: Trust,
  access: Access
): ChangedGroup {
  return wasm.createGroup(identity, keys, trust, access);
}

/** Checks and opens a group; `Untrusted` and `KeyChanged` name the manager's `account`. */
export function openGroup(
  identity: string,
  trust: Trust,
  id: string,
  state: GroupState,
  access: Access
): { group: Group; trust: Trust } {
  return wasm.openGroup(identity, trust, id, state, access);
}

/** The proof of the account's key that deletes a group. Keep it out of logs. */
export function vaultProof(keys: VaultKeys): string {
  return wasm.vaultProof(keys);
}

/**
 * The group with exactly `seats` in it, proven with the account's `keys`; `renew` replaces its key
 * even when nobody left.
 */
export function changeGroup(
  group: Group,
  identity: string,
  keys: VaultKeys,
  trust: Trust,
  seats: Seat[],
  access: Access,
  renew = false
): ChangedGroup {
  return wasm.changeGroup(group, identity, keys, trust, seats, renew, access);
}

/** Whether the group still lists an earlier key of this account: renew it before writing. */
export function needsRenewal(group: Group, identity: string): boolean {
  return wasm.needsRenewal(group, identity);
}

/** The group's key, or the earlier one with the id `kid`. */
export function groupKeys(group: Group, kid?: string): VaultKeys {
  return wasm.groupKeys(group, kid);
}

// Attachment files: 64 KiB chunks, each encrypted on its own. A `Blob` is read and built one
// chunk at a time, so the browser can keep it on disk and only a chunk is in memory.

async function read(file: Blob, start: number, length: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
}

/** Encrypts the file of attachment `id`. */
export async function sealFile(keys: VaultKeys, id: string, file: Blob): Promise<Blob> {
  const size = wasm.fileChunkBytes();
  const sealer = new wasm.FileSealer(keys, id);
  try {
    const parts = [new Blob([sealer.header() as Uint8Array<ArrayBuffer>])];
    const count = Math.max(1, Math.ceil(file.size / size));
    for (let index = 0; index < count; index++) {
      const chunk = await read(file, index * size, size);
      parts.push(new Blob([sealer.seal(chunk, index + 1 === count) as Uint8Array<ArrayBuffer>]));
    }
    return new Blob(parts);
  } finally {
    sealer.free();
  }
}

/** Decrypts the file of attachment `id`; `Damaged` when it was changed, cut off or of another key. */
export async function openFile(keys: VaultKeys, id: string, file: Blob): Promise<Blob> {
  const start = wasm.fileHeaderBytes();
  const size = wasm.sealedChunkBytes();
  const opener = new wasm.FileOpener(keys, id, await read(file, 0, start), file.size);
  try {
    const parts: Blob[] = [];
    for (let index = 0; index < opener.chunks(); index++) {
      const chunk = await read(file, start + index * size, size);
      parts.push(new Blob([opener.open(index, chunk) as Uint8Array<ArrayBuffer>]));
    }
    return new Blob(parts);
  } finally {
    opener.free();
  }
}

/** How many of a file's first bytes `opensFile` needs to tell its key. */
export function fileProbeBytes(): number {
  return wasm.fileHeaderBytes() + wasm.sealedChunkBytes();
}

/** True when a file of `size` bytes that starts with `head` looks encrypted. */
export function isSealedFile(head: Uint8Array, size: number): boolean {
  return wasm.isSealedFile(head, size);
}

/**
 * True when `keys` encrypted the file of attachment `id`, from its first `fileProbeBytes` (all of
 * a smaller file) and its size: its first chunk opens.
 */
export function opensFile(keys: VaultKeys, id: string, head: Uint8Array, size: number): boolean {
  const start = wasm.fileHeaderBytes();
  try {
    const opener = new wasm.FileOpener(keys, id, head.subarray(0, start), size);
    try {
      opener.open(0, head.subarray(start, start + wasm.sealedChunkBytes()));
      return true;
    } finally {
      opener.free();
    }
  } catch {
    return false;
  }
}

/** The shortest passphrase, in characters. */
export function passphraseMin(): number {
  return wasm.passphraseMin();
}

// The account's key vault (rsauth ADR-007, `docs/e2ee.md`): the routes' JSON shapes, as rsauth's
// client library reads and writes them.

/** The data key as the app caches it. */
export type VaultKeys = { kid: string; key: string };

/** `server`: the server holds a copy of the key too, sealed under its own. */
export type VaultSlotKind = "passphrase" | "recovery_key" | "security_key" | "password" | "server";

/** Argon2id parameters and salt of a passphrase slot. */
export type VaultKdf = { alg: string; m: number; t: number; p: number; salt: string };

export type VaultSlot = {
  id: string;
  kind: VaultSlotKind;
  scheme: string;
  label: string;
  /** Not on the server's slot, whose copy of the key is kept apart. */
  wrap?: string;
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
  /** The account's first sharing key, sealed under the data key. */
  sharing: SharingUpdate;
  /** The data key sealed to the server's public key, while the server can open the account. */
  serverKey?: string;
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
  /** The data key sealed to the server, when the change lets it open the account again. */
  serverKey?: string;
};

/** The `POST /auth/vault/rotate` body. Holds the proof: keep it out of logs. */
export type VaultRotation = {
  epoch: number;
  proof: string;
  scheme: string;
  kid: string;
  verifier: string;
  seal: string;
  slots: VaultSlot[];
  retiredSeal: string;
  retiredWrap: string;
  sharing?: SharingUpdate;
  /** The new data key sealed to the server, while the server can open the account. */
  serverKey?: string;
};

/**
 * A key the account no longer uses (`GET /auth/vault/retired`): proof that a holder of it ended
 * it, and after a rotation the key itself, wrapped under the one that replaced it.
 */
export type RetiredKey = {
  kid: string;
  epoch: number;
  nextKid?: string;
  /** Neither is there for a key that ended because the person started over. */
  seal?: string;
  wrap?: string;
};

/**
 * What a device remembers of an account's vault (rsauth ADR-029): no secret, kept across
 * sign-outs under `memoryPlace`, and `null` before the first check.
 */
export type Memory = {
  kid: string;
  epoch: number;
  verifier: string;
  access: Access;
} | null;

/**
 * What to do with the account's records (`standing`). `create`: make a vault without asking.
 * `ask_server`: ask the server for the key, without asking the person. `locked`: send nothing
 * until the person unlocks. `ready`: store `memory`, then send records under the held key.
 */
export type Standing =
  | { standing: "create" | "ask_server" | "locked" }
  | { standing: "ready"; memory: NonNullable<Memory> };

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
  /** Lets the server open the account again, with its public key. */
  openToServer?: { server: string; account: string };
};

/** Extra `name`s of vault failures, next to `CryptoErrorName`. */
export type VaultErrorName =
  | "WrongSecret"
  | "WeakPassphrase"
  | "RecoveryTypo"
  | "Rollback"
  | "Unproven"
  | "StartedOver"
  | "OnlyMyDevices"
  | "UnknownScheme"
  | "UnknownVaultScheme"
  | "UnknownAlgorithm"
  | "MissingSlot"
  | "NoPrf"
  | "StalePassword"
  | "Untrusted"
  | "KeyChanged"
  | "OnlyPassword";

/** True when `error` is a vault failure with that name. */
export function isVaultError(error: unknown, name: VaultErrorName | CryptoErrorName): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * The vault of an account's first sign-in, made without asking anything: a new data key and
 * sharing key, sealed to the server's public key, for the start epoch `start`
 * (`GET /auth/vault/next`).
 */
export function createVault(
  account: string,
  serverKey: string,
  start: number
): { vault: NewVault; keys: VaultKeys } {
  return wasm.createVault(account, serverKey, start);
}

/** Where to keep what this device remembers of an account (`Memory`). */
export function memoryPlace(server: string, username: string): string {
  return wasm.memoryPlace(server, username);
}

/** A key pair made for one `POST /auth/vault/open`. Call `free` after `open`. */
export function deviceKey(): {
  readonly publicKey: string;
  open(memory: Memory, header: VaultHeader, account: string, sealed: string): VaultKeys;
  free(): void;
} {
  const pair = new wasm.DeviceKey();
  return {
    publicKey: pair.publicKey(),
    open: (memory, header, account, sealed) => pair.open(memory, header, account, sealed),
    free: () => pair.free(),
  };
}

/** The `PUT /auth/vault/server` body that gives the server its copy of the key again. */
export function repairServerKey(
  header: VaultHeader,
  keys: VaultKeys,
  server: string,
  account: string
): { epoch: number; proof: string; serverKey: string } {
  return wasm.repairServerKey(header, keys, server, account);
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

/**
 * Throws `Forged` or `Rollback` unless the header is sealed with the key and, with `seen`, not
 * older than that epoch.
 */
export function checkVault(header: VaultHeader, keys: VaultKeys, seen: number | null): void {
  wasm.checkVault(header, keys, seen ?? undefined);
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

/**
 * What the vault this device just read means for it: `held` is the key it keeps, `retired` the
 * account's retired keys, needed only when `held` is not the vault's key. Throws when the device
 * must send nothing: `Rollback` or `Forged` when the server changed the vault, `Unproven` when
 * nothing proves that the held key ended, `StartedOver` when the account was started over.
 */
export function standing(
  held: VaultKeys | undefined,
  memory: Memory,
  header: VaultHeader | undefined,
  retired: RetiredKey[]
): Standing {
  return wasm.standing(held, memory, header, retired);
}

/** A key made to replace the account's, with the slots that open it. */
export type Replacement = { keys: VaultKeys; slots: VaultSlot[] };

/**
 * A new key for `rotateVault`, opened by the passphrase and by the recovery key, which is shown
 * once (about a second of work). Changes nothing by itself.
 */
export function newKeys(passphrase: string): { replacement: Replacement; recovery: string } {
  return wasm.newKeys(normal(passphrase));
}

/** The account's sharing state, which a new data key carries over. */
export type CarriedSharing = { identity: string; trust: Trust; revision: number };

/**
 * The request that replaces the vault's key, and the header the server will store. Who can open
 * the account stays: give the server's public key exactly while the server can.
 */
export function rotateVault(
  header: VaultHeader,
  keys: VaultKeys,
  replacement: Replacement,
  seen: number | null,
  sharing: CarriedSharing,
  server?: string
): { rotation: VaultRotation; header: VaultHeader } {
  return wasm.rotateVault(header, keys, replacement, seen ?? undefined, sharing, server);
}

/**
 * The switch to "Only my devices can open it": a rotation that also replaces the sharing key and
 * removes the server's copy. `groups` are those this account manages, all opened before. Use the
 * returned sharing key and trust once the server took the rotation, then renew each group.
 */
export function onlyMyDevices(
  header: VaultHeader,
  keys: VaultKeys,
  replacement: Replacement,
  seen: number | null,
  sharing: CarriedSharing,
  groups: string[]
): {
  rotation: VaultRotation;
  header: VaultHeader;
  sharing: { identity: string; trust: Trust };
} {
  return wasm.onlyMyDevices(header, keys, replacement, seen ?? undefined, sharing, groups);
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

/** A sign-in also gives the proof that it is for one server (rsauth ADR-027). */
export type OpaqueSignedIn = OpaqueFinished & { serverProof: string };

/**
 * One OPAQUE operation of password sign-in (rsauth ADR-011): send `request` with the start, then
 * `finish` with the server's answer and send its `message` with the finish. The password stays
 * on the device. `finish` works once and releases the client state; call `free` instead when the
 * start fails.
 */
export type OpaqueClient<Finished = OpaqueFinished> = {
  readonly request: string;
  finish(response: string): Finished;
  free(): void;
};

function client<Finished>(
  state: wasm.OpaqueLogin | wasm.OpaqueRegistration,
  finish: (response: string) => Finished
): OpaqueClient<Finished> {
  return {
    request: state.request,
    finish(response) {
      try {
        return finish(response);
      } finally {
        state.free();
      }
    },
    free: () => state.free(),
  };
}

/**
 * A sign-in to the server at the origin `server`: `request` is the `credentialRequest`, and
 * `finish(credentialResponse)` gives the `credentialFinalization`, the `serverProof` and the export
 * key (about half a second of key stretching). `finish` throws
 * `WrongPassword` when the password does not open the account's record, or there is no account.
 */
export function opaqueLogin(password: string, server: string): OpaqueClient<OpaqueSignedIn> {
  const state = new wasm.OpaqueLogin(password);
  return client(state, (response) => state.finish(password, response, server));
}

/**
 * A sign-up or new password: `request` is the `registrationRequest`, and
 * `finish(registrationResponse)` gives the `registrationRecord` and the new password's export key. Throws `WeakPassword` unless the password has 12 to 256 bytes (the server
 * cannot check it).
 */
export function opaqueRegistration(password: string): OpaqueClient {
  const state = new wasm.OpaqueRegistration(password);
  return client(state, (response) => state.finish(password, response));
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
