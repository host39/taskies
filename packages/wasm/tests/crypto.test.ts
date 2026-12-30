import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  changeVault,
  createVault,
  deviceKey,
  isCryptoError,
  isEnvelope,
  isOpaqueError,
  isSealedFile,
  isVaultError,
  ListKeys,
  loadCrypto,
  newKeys,
  olderKeys,
  opaqueLogin,
  opaqueRegistration,
  opaqueRekey,
  openFile,
  openRecord,
  passwordSlot,
  qrCode,
  type RetiredKey,
  sealFile,
  sealRecord,
  standing,
  unlockPassphrase,
  unlockPassword,
  unlockRecovery,
  wrapPassword,
} from "#ts/crypto";

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadCrypto({
    module_or_path: await readFile(new URL("taskies_crypto_wasm_bg.wasm", pkg)),
  });
});

const PASSPHRASE = "correct horse battery";
const SERVER = "https://tasks.example.com";
const ACCOUNT = "01890a5d-ac96-774b-bcce-b302099a8057";
/** A new vault of epoch 1 the server can open, as the server would store it, and its key. */
const automatic = () => {
  const made = createVault(ACCOUNT, deviceKey().publicKey, 1);
  const { scheme, kid, verifier, seal, slots } = made.vault;
  return {
    header: { scheme, kid, verifier, seal, slots, epoch: 1 },
    keys: made.keys,
    sharing: { ...made.vault.sharing, revision: 1 },
  };
};
/** The same vault with a passphrase slot too, at epoch 2. */
const vault = () => {
  const { header, keys, sharing } = automatic();
  return { header: changeVault(header, keys, { passphrase: PASSPHRASE }, 1).header, keys, sharing };
};

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("did not throw");
}

describe("standing", () => {
  const name = (run: () => unknown) => (thrown(run) as Error).name;

  test("a new account makes a vault, and a device asks the server for the key", () => {
    const { header, keys } = automatic();
    expect(standing(undefined, null, undefined, [])).toEqual({ standing: "create" });
    expect(standing(undefined, null, header, [])).toEqual({ standing: "ask_server" });
    expect(standing(keys, null, header, [])).toMatchObject({
      standing: "ready",
      memory: { kid: keys.kid, epoch: 1, access: "server" },
    });
  });

  test("rebuilding a missing vault keeps a key that the device still holds", () => {
    const { keys } = automatic();
    const pair = deviceKey();
    try {
      const { vault, keys: reused } = createVault(ACCOUNT, pair.publicKey, 2, keys);
      expect(reused).toEqual(keys);
      expect(vault).toMatchObject({ kid: keys.kid, epoch: 2 });
    } finally {
      pair.free();
    }
  });

  test("a replaced key still opens through the new one", () => {
    const { header, keys, sharing } = vault();
    const { replacement, recovery } = newKeys("another long passphrase");
    expect(recovery.split("-")).toHaveLength(11);
    const lists = ListKeys.open(keys, ACCOUNT, "server", sharing, 0);
    const { rotation, header: next } = lists.enableEndToEnd(header, replacement, null);
    lists.free();
    expect(next.epoch).toBe(3);
    expect(unlockRecovery(next, recovery, null)).toMatchObject({ keys: replacement.keys });
    expect(rotation.sharing.publicKey).not.toEqual(sharing.publicKey);
    const retired: RetiredKey = {
      kid: keys.kid,
      epoch: rotation.epoch,
      nextKid: rotation.kid,
      seal: rotation.retiredSeal,
      wrap: rotation.retiredWrap,
    };
    const ready = standing(replacement.keys, null, next, []);
    expect(ready).toMatchObject({ memory: { access: "end_to_end" } });
    const memory = ready.standing === "ready" ? ready.memory : null;
    expect(standing(undefined, memory, next, [])).toEqual({ standing: "locked" });
    expect(name(() => standing(replacement.keys, memory, header, []))).toBe("Rollback");
    expect(olderKeys(replacement.keys, [retired])).toEqual([keys]);
    expect(olderKeys(keys, [retired])).toEqual([]);
  });

  test("refuses short passphrases", () => {
    const weak = thrown(() => newKeys("a".repeat(11)));
    expect(isVaultError(weak, "WeakPassphrase")).toBe(true);
    expect(newKeys("a".repeat(12)).replacement.slots[0]?.kind).toBe("passphrase");
  });
});

describe("records and files", () => {
  test("round trip and stay bound to their record", () => {
    const { keys } = vault();
    const task = { id: "t1", title: "Pay rent" };
    const envelope = sealRecord(keys, "tasks", "t1", task);
    expect(isEnvelope(envelope)).toBe(true);
    expect(isEnvelope(task)).toBe(false);
    expect(JSON.stringify(envelope)).not.toContain("Pay rent");
    expect(openRecord(keys, "tasks", "t1", envelope)).toEqual(task);
    const moved = thrown(() => openRecord(keys, "tasks", "t2", envelope));
    expect(isCryptoError(moved, "Damaged")).toBe(true);
    const other = thrown(() => openRecord(vault().keys, "tasks", "t1", envelope));
    expect(isCryptoError(other, "OtherKey")).toBe(true);
  });

  test("files are encrypted in chunks and refuse a missing end", async () => {
    const { keys } = vault();
    for (const size of [0, 5, 64 * 1024, 64 * 1024 + 1, 200_000]) {
      const bytes = new Uint8Array(size).map((_, index) => index % 251);
      const sealed = await sealFile(keys, "a1", new Blob([bytes]));
      const chunks = Math.max(1, Math.ceil(size / (64 * 1024)));
      expect(sealed.size).toBe(size + 36 + chunks * 16);
      const opened = await openFile(keys, "a1", sealed);
      expect(new Uint8Array(await opened.arrayBuffer())).toEqual(bytes);
      expect(isSealedFile(new Uint8Array(await sealed.arrayBuffer()), sealed.size)).toBe(true);
      await expect(openFile(keys, "a2", sealed)).rejects.toThrow();
      await expect(openFile(vault().keys, "a1", sealed)).rejects.toThrow();
      await expect(openFile(keys, "a1", sealed.slice(0, sealed.size - 1))).rejects.toThrow();
    }
    const plain = new TextEncoder().encode("RSF hello");
    expect(isSealedFile(plain, plain.length)).toBe(false);
  });
});

// The ristretto255 base point: a valid group element, enough for a registration response
// (evaluated element and server key) that the client can finish.
const POINT = "4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY";

describe("opaque", () => {
  test("makes base64url messages without sending the password", () => {
    const login = opaqueLogin(PASSPHRASE, SERVER);
    expect(login.request).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(login.request).not.toContain(btoa(PASSPHRASE).replace(/=+$/, ""));
    login.free();
    const registration = opaqueRegistration(PASSPHRASE, 15);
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
        thrown(() => opaqueRegistration(PASSPHRASE, PASSPHRASE.length + 1)),
        "WeakPassword"
      )
    ).toBe(true);
    const login = opaqueLogin(PASSPHRASE, SERVER);
    expect(
      isOpaqueError(
        thrown(() => login.finish("not base64url!")),
        "Malformed"
      )
    ).toBe(true);
  });

  test("a setup rekey accepts an existing password below the current signup minimum", () => {
    const rekey = opaqueRekey("existing");
    const point = Buffer.from(POINT, "base64url");
    const finished = rekey.finish(Buffer.concat([point, point]).toString("base64url"));
    expect(Buffer.from(finished.message, "base64url")).toHaveLength(192);
  });

  test("a response that is not the account's record does not open", () => {
    const login = opaqueLogin(PASSPHRASE, SERVER);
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

  test("the export key wraps the data key and unlocks it, and every call zeroes it", () => {
    const { header, keys } = vault();
    const key = exportKey(7);
    const added = wrapPassword(header, keys, key, 2);
    expect(key.every((byte) => byte === 0)).toBe(true);
    const slot = passwordSlot(added.header);
    expect(slot).toMatchObject({ kind: "password", label: "Password" });
    expect(slot?.salt).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(added.change.add).toHaveLength(1);

    const again = exportKey(7);
    const opened = unlockPassword(added.header, again, 3);
    expect(again.every((byte) => byte === 0)).toBe(true);
    expect(opened).toEqual({ keys, slot: slot?.id });
    // The data key, the same for every slot.
    expect(unlockPassphrase(added.header, PASSPHRASE, 3).keys).toEqual(keys);
  });

  test("a new password replaces the slot in place; the old export key is stale", () => {
    const { header, keys } = vault();
    const first = wrapPassword(header, keys, exportKey(1), 2).header;
    const id = passwordSlot(first)?.id;
    const second = wrapPassword(first, keys, exportKey(2), 3);
    expect(second.change.add).toEqual([]);
    expect(second.change.replace.map((slot) => slot.id)).toEqual([id]);
    expect(passwordSlot(second.header)?.id).toBe(id);
    const old = exportKey(1);
    expect(
      isVaultError(
        thrown(() => unlockPassword(second.header, old, 4)),
        "StalePassword"
      )
    ).toBe(true);
    // Zeroed on failure too.
    expect(old.every((byte) => byte === 0)).toBe(true);
    expect(unlockPassword(second.header, exportKey(2), 4).keys).toEqual(keys);
  });

  test("a vault without a password slot says so", () => {
    const { header } = vault();
    expect(
      isVaultError(
        thrown(() => unlockPassword(header, exportKey(1), 2)),
        "MissingSlot"
      )
    ).toBe(true);
  });

  test("wrapping into a vault of password slots only throws OnlyPassword", () => {
    const { header, keys } = vault();
    const added = wrapPassword(header, keys, exportKey(1), 2).header;
    const alone = { ...added, slots: added.slots.filter((slot) => slot.kind === "password") };
    const error = thrown(() => wrapPassword(alone, keys, exportKey(2), 3));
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
