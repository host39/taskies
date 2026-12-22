// The messages between the page and the passphrase worker (`@web/sync/passphrase/worker`), and the worker's
// side of them. Every vault call that stretches a passphrase with Argon2id (about a second in a
// laptop browser, 2 to 3 s on a phone, `docs/e2ee.md`) runs there: unlocking with the passphrase,
// making the vault or a key to replace its own, and a change that sets a new passphrase. So does the main key of an EteSync
// account (Argon2id with 256 MiB, `docs/sync.md`, "EteSync"). One worker serves one call and the
// page terminates it with the answer, so the passphrase, the data key, and the 64 MiB of Argon2
// memory leave with its heap.

import {
  changeVault,
  createVault,
  loadCrypto,
  newKeys,
  type Unlocked,
  unlockPassphrase,
  type VaultEdit,
  type VaultHeader,
  type VaultKeys,
} from "@taskies/wasm/crypto";
import { loadEtesync, mainKey } from "@taskies/wasm/etesync";

/** What the page sends: one call, with its arguments. */
export type Command =
  | { type: "unlock"; header: VaultHeader; passphrase: string; seen: number | null }
  | { type: "create"; passphrase: string; start: number }
  | { type: "replace"; passphrase: string }
  | { type: "etesync"; salt: string; password: string }
  | {
      type: "change";
      header: VaultHeader;
      keys: VaultKeys;
      edit: VaultEdit;
      seen: number | null;
    };

/** What each call answers. */
export type Results = {
  unlock: Unlocked;
  create: ReturnType<typeof createVault>;
  replace: ReturnType<typeof newKeys>;
  change: ReturnType<typeof changeVault>;
  etesync: string;
};

/** What the worker answers: the call's result, or a failure by name. */
export type Reply =
  | { type: "done"; result: Results[Command["type"]] }
  | { type: "failed"; name: string; message: string };

function call(command: Command): Results[Command["type"]] {
  switch (command.type) {
    case "unlock":
      return unlockPassphrase(command.header, command.passphrase, command.seen);
    case "create":
      return createVault(command.passphrase, command.start);
    case "replace":
      return newKeys(command.passphrase);
    case "change":
      return changeVault(command.header, command.keys, command.edit, command.seen);
    case "etesync":
      return mainKey(command.salt, command.password);
  }
}

/** The worker's side: runs one command and answers it, never throwing. */
export async function run(command: Command): Promise<Reply> {
  try {
    await (command.type === "etesync" ? loadEtesync() : loadCrypto());
    return { type: "done", result: call(command) };
  } catch (caught) {
    if (caught instanceof Error) {
      return { type: "failed", name: caught.name, message: caught.message };
    }
    return { type: "failed", name: "Failed", message: "The passphrase work failed." };
  }
}
