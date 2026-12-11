import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  changeVault,
  checkKeyring,
  createVault,
  isCryptoError,
  isEnvelope,
  isOpaqueError,
  isVaultError,
  keyringOff,
  loadCrypto,
  opaqueLogin,
  opaqueRegistration,
  openFile,
  openRecord,
  passphraseMin,
  passwordSlot,
  qrCode,
  sealedSize,
  sealFile,
  sealRecord,
  unlockPassphrase,
  unlockPassword,
  type VaultHeader,
  verifyKeyring,
  wrapPassword,
} from "#ts/crypto";

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadCrypto({
    module_or_path: await readFile(new URL("taskies_crypto_wasm_bg.wasm", pkg)),
  });
});

const PASSPHRASE = "correct horse battery";
/** A new vault's key, as `{ keyring: { kid }, key }` for the record and file tests. */
const created = () => {
  const { keys } = createVault(PASSPHRASE, 1);
  return { keyring: { kid: keys.kid }, key: keys.key };
};

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("did not throw");
}

describe("keyring", () => {
  test("says off for the key, sealed with it", () => {
    const { keys } = createVault(PASSPHRASE, 1);
    const off = keyringOff(keys, 3000);
    checkKeyring(off);
    expect(off).toMatchObject({ id: "keyring", v: 1, kid: keys.kid, updatedAt: 3000 });
    expect(verifyKeyring(off, keys.key)).toBe(true);
    expect(verifyKeyring({ ...off, updatedAt: 3001 }, keys.key)).toBe(false);
    const other = createVault(PASSPHRASE, 1).keys;
    expect(verifyKeyring(off, other.key)).toBe(false);
  });

  test("refuses short passphrases", () => {
    const weak = thrown(() => createVault("short", 1));
    expect(isVaultError(weak, "WeakPassphrase")).toBe(true);
    expect(passphraseMin()).toBe(12);
  });
});

describe("records and files", () => {
  test("round trip and stay bound to their record", () => {
    const { keyring, key } = created();
    const task = { id: "t1", title: "Pay rent" };
    const envelope = sealRecord(key, keyring.kid, "tasks", "t1", task);
    expect(isEnvelope(envelope)).toBe(true);
    expect(isEnvelope(task)).toBe(false);
    expect(JSON.stringify(envelope)).not.toContain("Pay rent");
    expect(openRecord(key, keyring.kid, "tasks", "t1", envelope)).toEqual(task);
    expect(
      isCryptoError(
        thrown(() => openRecord(key, keyring.kid, "tasks", "t2", envelope)),
        "Damaged"
      )
    ).toBe(true);
  });

  test("files are 44 bytes larger once encrypted", () => {
    const { keyring, key } = created();
    const bytes = new TextEncoder().encode("hello");
    const sealed = sealFile(key, keyring.kid, "a1", bytes);
    expect(sealed.length).toBe(sealedSize(bytes.length));
    expect(sealedSize(5)).toBe(49);
    expect(openFile(key, keyring.kid, "a1", sealed)).toEqual(bytes);
  });
});

// The ristretto255 base point: a valid group element, enough for a registration response
// (evaluated element and server key) that the client can finish.
const POINT = "4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY";

describe("opaque", () => {
  test("makes base64url messages without sending the password", () => {
    const login = opaqueLogin(PASSPHRASE);
    expect(login.request).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(login.request).not.toContain(btoa(PASSPHRASE).replace(/=+$/, ""));
    login.free();
    const registration = opaqueRegistration(PASSPHRASE);
    const point = Buffer.from(POINT, "base64url");
    const finished = registration.finish(Buffer.concat([point, point]).toString("base64url"));
    // The record: the client's public key, a masking key, and the envelope (192 bytes).
    expect(Buffer.from(finished.message, "base64url")).toHaveLength(192);
    // The export key of the new password (SHA-512 output), for a vault's password slot.
    expect(finished.exportKey).toBeInstanceOf(Uint8Array);
    expect(finished.exportKey).toHaveLength(64);
    expect(finished.exportKey.some((byte) => byte !== 0)).toBe(true);
  });

  test("refuses short passwords and malformed answers", () => {
    expect(
      isOpaqueError(
        thrown(() => opaqueRegistration("short")),
        "WeakPassword"
      )
    ).toBe(true);
    const login = opaqueLogin(PASSPHRASE);
    expect(
      isOpaqueError(
        thrown(() => login.finish("not base64url!")),
        "Malformed"
      )
    ).toBe(true);
  });

  test("a response that is not the account's record does not open", () => {
    const login = opaqueLogin(PASSPHRASE);
    // Evaluated element, masking nonce, masked response, server nonce, server key share, MAC.
    const response = Buffer.alloc(320, 7);
    for (const offset of [0, 224]) Buffer.from(POINT, "base64url").copy(response, offset);
    const error = thrown(() => login.finish(response.toString("base64url")));
    expect(error).toBeInstanceOf(Error);
    expect(["WrongPassword", "Failed"]).toContain((error as Error).name);
  });
});

// The sign-in password as a vault slot (rsauth ADR-016): any 64 bytes stand in for an export key.
describe("password slots", () => {
  const exportKey = (fill: number) => new Uint8Array(64).fill(fill);
  const vault = () => {
    const made = createVault(PASSPHRASE, 1);
    return { header: { ...made.vault, epoch: 1 } as VaultHeader, keys: made.keys };
  };

  test("the export key wraps the data key and unlocks it, and every call zeroes it", () => {
    const { header, keys } = vault();
    const key = exportKey(7);
    const added = wrapPassword(header, keys, key, 1);
    expect(key.every((byte) => byte === 0)).toBe(true);
    const slot = passwordSlot(added.header);
    expect(slot).toMatchObject({ kind: "password", label: "Password" });
    expect(slot?.salt).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(added.change.add).toHaveLength(1);

    const again = exportKey(7);
    const opened = unlockPassword(added.header, again, 2);
    expect(again.every((byte) => byte === 0)).toBe(true);
    expect(opened).toEqual({ keys, slot: slot?.id });
    // The data key, the same for every slot.
    expect(unlockPassphrase(added.header, PASSPHRASE, 2).keys).toEqual(keys);
  });

  test("a new password replaces the slot in place; the old export key is stale", () => {
    const { header, keys } = vault();
    const first = wrapPassword(header, keys, exportKey(1), 1).header;
    const id = passwordSlot(first)?.id;
    const second = wrapPassword(first, keys, exportKey(2), 2);
    expect(second.change.add).toEqual([]);
    expect(second.change.replace.map((slot) => slot.id)).toEqual([id]);
    expect(passwordSlot(second.header)?.id).toBe(id);
    const old = exportKey(1);
    expect(
      isVaultError(
        thrown(() => unlockPassword(second.header, old, 3)),
        "StalePassword"
      )
    ).toBe(true);
    // Zeroed on failure too.
    expect(old.every((byte) => byte === 0)).toBe(true);
    expect(unlockPassword(second.header, exportKey(2), 3).keys).toEqual(keys);
  });

  test("a vault without a password slot says so", () => {
    const { header } = vault();
    expect(
      isVaultError(
        thrown(() => unlockPassword(header, exportKey(1), 1)),
        "MissingSlot"
      )
    ).toBe(true);
  });

  test("a vault of password slots only is refused", () => {
    const { header, keys } = vault();
    const added = wrapPassword(header, keys, exportKey(1), 1).header;
    const others = added.slots.filter((slot) => slot.kind !== "password").map((slot) => slot.id);
    const error = thrown(() => changeVault(added, keys, { remove: others }, 2));
    expect(isVaultError(error, "Invalid")).toBe(true);
    expect((error as Error).message).toContain("a password slot cannot be the only slot");
  });

  test("wrapping into a vault of password slots only throws OnlyPassword", () => {
    const { header, keys } = vault();
    const added = wrapPassword(header, keys, exportKey(1), 1).header;
    const alone = { ...added, slots: added.slots.filter((slot) => slot.kind === "password") };
    const error = thrown(() => wrapPassword(alone, keys, exportKey(2), 1));
    expect(isVaultError(error, "OnlyPassword")).toBe(true);
  });
});

describe("QR codes", () => {
  test("a setup link becomes square rows with the finder pattern in the corner", () => {
    const rows = qrCode("otpauth://totp/Taskies:jane?secret=JBSWY3DPEHPK3PXP&issuer=Taskies");
    expect(rows.length).toBeGreaterThanOrEqual(21);
    expect(rows.every((row) => row.length === rows.length)).toBe(true);
    expect(rows[0]?.slice(0, 7)).toEqual(Array(7).fill(true));
    expect(rows[1]?.[1]).toBe(false);
  });

  test("text too long for a QR code throws Invalid", () => {
    expect(() => qrCode("x".repeat(4000))).toThrow();
    try {
      qrCode("x".repeat(4000));
    } catch (error) {
      expect(isCryptoError(error, "Invalid")).toBe(true);
    }
  });
});
