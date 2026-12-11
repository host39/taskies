import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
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
  qrCode,
  sealedSize,
  sealFile,
  sealRecord,
  verifyKeyring,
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
    const record = registration.finish(Buffer.concat([point, point]).toString("base64url"));
    // The record: the client's public key, a masking key, and the envelope (192 bytes).
    expect(Buffer.from(record, "base64url")).toHaveLength(192);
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
