import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  checkKeyring,
  createKeyring,
  disableKeyring,
  isCryptoError,
  isEnvelope,
  isOpaqueError,
  loadCrypto,
  opaqueLogin,
  opaqueRegistration,
  openFile,
  openRecord,
  passphraseMin,
  qrCode,
  recoverKeyring,
  rewrapKeyring,
  sealedSize,
  sealFile,
  sealRecord,
  unlockKeyring,
  verifyKeyring,
} from "#ts/crypto";

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadCrypto({
    module_or_path: await readFile(new URL("taskies_crypto_wasm_bg.wasm", pkg)),
  });
});

const PASSPHRASE = "correct horse battery";
const created = () => createKeyring(PASSPHRASE, 1000);

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("did not throw");
}

describe("keyring", () => {
  test("unlocks with the passphrase in any Unicode form and the recovery key", () => {
    const { keyring, key, recovery } = createKeyring("passphrase ça va bien", 1000);
    checkKeyring(keyring);
    expect(keyring.enabled).toBe(true);
    expect(keyring.passphrase?.kdf).toMatchObject({ alg: "argon2id", m: 65536, t: 10, p: 1 });
    // "ç" typed as "c" plus a combining cedilla.
    expect(unlockKeyring(keyring, "passphrase ça va bien")).toBe(key);
    expect(recoverKeyring(keyring, recovery.toLowerCase())).toBe(key);
    expect(recovery.split("-")).toHaveLength(11);
  });

  test("names its failures", () => {
    const { keyring, recovery } = created();
    expect(
      isCryptoError(
        thrown(() => unlockKeyring(keyring, "wrong passphrase!")),
        "WrongPassphrase"
      )
    ).toBe(true);
    const typo = `${recovery.slice(0, -1)}${recovery.endsWith("A") ? "B" : "A"}`;
    expect(
      isCryptoError(
        thrown(() => recoverKeyring(keyring, typo)),
        "RecoveryTypo"
      )
    ).toBe(true);
    const weak = thrown(() => createKeyring("short", 1));
    expect(isCryptoError(weak, "WeakPassphrase")).toBe(true);
    expect((weak as Error).message).toBe(
      `The passphrase must have at least ${passphraseMin()} characters.`
    );
  });

  test("rewraps and disables with the key", () => {
    const { keyring, key } = created();
    const next = rewrapKeyring(keyring, key, "another long passphrase", 2000);
    expect(unlockKeyring(next, "another long passphrase")).toBe(key);
    const off = disableKeyring(next, key, 3000);
    expect(off.enabled).toBe(false);
    expect(off.passphrase).toBeUndefined();
    expect(verifyKeyring(off, key)).toBe(true);
    expect(verifyKeyring({ ...off, updatedAt: 3001 }, key)).toBe(false);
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
