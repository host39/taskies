// A key vault for fake servers: one that the server can open, as a first sign-in makes it.

import { createVault, deviceKey, type VaultHeader, type VaultKeys } from "@taskies/wasm/crypto";

/** The account's id on the fake server. */
export const USER = "01890a5d-ac96-774b-bcce-b302099a8057";

/** A public key to seal the server's copy to. The fake server never opens it. */
export function serverPublicKey(): string {
  const pair = deviceKey();
  const key = pair.publicKey;
  pair.free();
  return key;
}

export function testVault(epoch = 1): { header: VaultHeader; keys: VaultKeys } {
  const { vault, keys } = createVault(USER, serverPublicKey(), epoch);
  const { sharing: _, serverKey: __, ...header } = vault;
  return { header: { ...header, epoch }, keys };
}
