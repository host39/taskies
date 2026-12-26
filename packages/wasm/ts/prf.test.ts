// Security keys and passkeys as vault slots (rsauth ADR-012) against a fake authenticator whose
// PRF output is a deterministic function of its secret and the salt, as a real one's is.

import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  type CredentialJson,
  changeVault,
  createVault,
  credentialJson,
  deviceKey,
  evaluationOptions,
  isRpId,
  isVaultError,
  loadCrypto,
  type RequestOptionsJson,
  readCreated,
  securityKeyOptions,
  unlockOptions,
  unlockSecurityKey,
  usableKeys,
  type VaultHeader,
  type VaultKeys,
  withoutPrf,
} from "#ts/crypto";

const RP = "tasks.example.com";
let vault: { header: VaultHeader; keys: VaultKeys };

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadCrypto({
    module_or_path: await readFile(new URL("taskies_crypto_wasm_bg.wasm", pkg)),
  });
  const created = createVault("01890a5d-ac96-774b-bcce-b302099a8057", deviceKey().publicKey, 1);
  const { scheme, kid, verifier, seal, slots } = created.vault;
  vault = { header: { scheme, kid, verifier, seal, slots, epoch: 1 }, keys: created.keys };
});

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("did not throw");
}

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** A key: a credential id and a secret its PRF output comes from. */
class Authenticator {
  readonly id: string;
  constructor(
    private readonly secret: string,
    readonly prf = true
  ) {
    this.id = encode(new TextEncoder().encode(`credential-${secret}`));
  }

  output(salt: string): string {
    return createHmac("sha256", this.secret).update(salt).digest("base64url");
  }

  credential(prf?: CredentialJson["clientExtensionResults"]): CredentialJson {
    return { id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: prf ?? {} };
  }

  /** `navigator.credentials.create`: with or without the output at creation. */
  create(salt: string, evaluate = true): CredentialJson {
    if (!this.prf) return this.credential({ credProps: { rk: false } });
    return this.credential(
      evaluate
        ? { prf: { enabled: true, results: { first: this.output(salt) } } }
        : { prf: { enabled: true } }
    );
  }

  /** `navigator.credentials.get`: evaluates the salt the options map to this credential. */
  get(options: RequestOptionsJson): CredentialJson {
    const salt = options.extensions.prf.evalByCredential[this.id]?.first;
    if (!salt || !this.prf) return this.credential();
    return this.credential({ prf: { results: { first: this.output(salt) } } });
  }
}

/** Adds `key` to the vault as a slot, through the same steps as the app. */
function add(key: Authenticator, evaluate = true, header = vault.header) {
  const { options, salt } = securityKeyOptions(header, {
    rpId: RP,
    rpName: "Taskies",
    account: header.kid,
    name: "Server",
  });
  const created = key.create(salt, evaluate);
  const made = readCreated(created);
  const asserted = key.get(evaluationOptions(RP, made.credentialId, salt));
  return {
    options,
    made,
    edited: changeVault(
      header,
      vault.keys,
      { securityKey: { label: " Blue key ", rpId: RP, salt, created, asserted } },
      1
    ),
  };
}

describe("security key slots", () => {
  test("a key added to the vault unlocks it with one touch", () => {
    const blue = new Authenticator("blue");
    const { options, made, edited } = add(blue);
    expect(made).toEqual({ credentialId: blue.id, evaluated: true });
    expect(options.authenticatorSelection.userVerification).toBe("required");
    expect(options.rp).toEqual({ id: RP, name: "Taskies" });
    expect(options.user.id).not.toContain(vault.header.kid);
    const slot = edited.change.add[0];
    expect(slot).toMatchObject({ kind: "security_key", label: "Blue key", rpId: RP });
    expect(slot?.credentialId).toBe(blue.id);
    // The change carries no PRF output.
    expect(JSON.stringify(edited.change)).not.toContain(blue.output(slot?.prfSalt ?? ""));

    const header = { ...edited.header, epoch: 2 };
    const request = unlockOptions(header, RP);
    expect(request.allowCredentials).toEqual([{ type: "public-key", id: blue.id }]);
    const opened = unlockSecurityKey(header, blue.get(request), 1);
    expect(opened.keys).toEqual(vault.keys);
    expect(opened.slot).toBe(slot?.id);
  });

  test("a key that gives no output at creation is evaluated by the confirming touch", () => {
    const green = new Authenticator("green");
    const { made, edited } = add(green, false);
    expect(made.evaluated).toBe(false);
    const header = { ...edited.header, epoch: 2 };
    expect(unlockSecurityKey(header, green.get(unlockOptions(header, RP)), 1).keys).toEqual(
      vault.keys
    );
  });

  test("new keys exclude the ones that already hold a slot", () => {
    const { edited } = add(new Authenticator("red"));
    const header = { ...edited.header, epoch: 2 };
    const { options } = securityKeyOptions(header, {
      rpId: RP,
      rpName: "Taskies",
      account: header.kid,
      name: "Server",
    });
    expect(options.excludeCredentials.map((entry) => entry.id)).toEqual([
      new Authenticator("red").id,
    ]);
  });

  test("a key without PRF is refused before the second touch", () => {
    const plain = new Authenticator("plain", false);
    expect(
      isVaultError(
        thrown(() => readCreated(plain.create("salt"))),
        "NoPrf"
      )
    ).toBe(true);
    const disabled = plain.credential({ prf: { enabled: false } });
    expect(
      isVaultError(
        thrown(() => readCreated(disabled)),
        "NoPrf"
      )
    ).toBe(true);
  });

  test("a confirming touch with another output is refused", () => {
    const blue = new Authenticator("blue");
    const { salt } = securityKeyOptions(vault.header, {
      rpId: RP,
      rpName: "Taskies",
      account: vault.header.kid,
      name: "Server",
    });
    const created = blue.create(salt);
    // The same credential, but its output changed after creation.
    const later = new Authenticator("blue-later");
    const changed = blue.credential({ prf: { results: { first: later.output(salt) } } });
    const error = thrown(() =>
      changeVault(
        vault.header,
        vault.keys,
        { securityKey: { label: "Blue", rpId: RP, salt, created, asserted: changed } },
        1
      )
    );
    expect(isVaultError(error, "WrongSecret")).toBe(true);
  });

  test("the wrong key does not unlock", () => {
    const blue = new Authenticator("blue");
    const header = { ...add(blue).edited.header, epoch: 2 };
    const request = unlockOptions(header, RP);
    // Another key that holds no slot.
    const other = new Authenticator("other").credential({
      prf: { results: { first: new Authenticator("other").output("x") } },
    });
    expect(
      isVaultError(
        thrown(() => unlockSecurityKey(header, other, 1)),
        "MissingSlot"
      )
    ).toBe(true);
    // The right credential with another output.
    const forged = blue.credential({
      prf: { results: { first: new Authenticator("forged").output("x") } },
    });
    expect(
      isVaultError(
        thrown(() => unlockSecurityKey(header, forged, 1)),
        "WrongSecret"
      )
    ).toBe(true);
    // No PRF result at all.
    expect(
      isVaultError(
        thrown(() => unlockSecurityKey(header, blue.credential(), 1)),
        "NoPrf"
      )
    ).toBe(true);
    expect(request.allowCredentials).toHaveLength(1);
  });

  test("an older header than this device saw is refused, like a passphrase unlock", () => {
    const blue = new Authenticator("blue");
    const header = { ...add(blue).edited.header, epoch: 2 };
    const asserted = blue.get(unlockOptions(header, RP));
    expect(
      isVaultError(
        thrown(() => unlockSecurityKey(header, asserted, 3)),
        "Rollback"
      )
    ).toBe(true);
  });

  test("slots are offered only at their relying party, which the seal covers", () => {
    const header = { ...add(new Authenticator("blue")).edited.header, epoch: 2 };
    expect(usableKeys(header, RP)).toHaveLength(1);
    expect(usableKeys(header, "other.example.com")).toHaveLength(0);
    expect(
      isVaultError(
        thrown(() => unlockOptions(header, "other.example.com")),
        "MissingSlot"
      )
    ).toBe(true);
    const moved = {
      ...header,
      slots: header.slots.map((slot) =>
        slot.kind === "security_key" ? { ...slot, rpId: "other.example.com" } : slot
      ),
    };
    const blue = new Authenticator("blue");
    const request = unlockOptions(moved, "other.example.com");
    expect(
      isVaultError(
        thrown(() => unlockSecurityKey(moved, blue.get(request), 1)),
        "Forged"
      )
    ).toBe(true);
  });

  test("relying party ids are domains or localhost", () => {
    expect(isRpId(RP)).toBe(true);
    expect(isRpId("localhost")).toBe(true);
    expect(isRpId("192.168.1.20")).toBe(false);
    expect(isRpId("Tasks.Example.com")).toBe(false);
    expect(isRpId("intranet")).toBe(false);
  });

  test("browser credentials are read through their extension results, and stripped", () => {
    const output = new Uint8Array(32).fill(7);
    const raw = new TextEncoder().encode("raw-id");
    const credential = credentialJson({
      id: encode(raw),
      rawId: raw.buffer,
      type: "public-key",
      getClientExtensionResults: () => ({
        prf: { enabled: true, results: { first: output } },
        credProps: { rk: true },
      }),
    });
    expect(credential).toEqual({
      id: encode(raw),
      rawId: encode(raw),
      type: "public-key",
      clientExtensionResults: {
        prf: { enabled: true, results: { first: encode(output) } },
        credProps: { rk: true },
      },
    });
    expect(withoutPrf(credential)).toEqual({
      id: encode(raw),
      rawId: encode(raw),
      type: "public-key",
      clientExtensionResults: { credProps: { rk: true } },
    });
  });
});
