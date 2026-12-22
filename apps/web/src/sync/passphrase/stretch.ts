// The page's side of passphrase work: the vault calls that run Argon2id go to a dedicated worker
// (`@web/sync/passphrase/worker`), so the page stays responsive and can show progress while the
// passphrase is stretched. Each call starts a worker and terminates it with the answer: the
// passphrase and the data key it saw, and the 64 MiB that Argon2 took, go with its heap, and the
// page's own WebAssembly memory does not grow by that much. Failures throw an `Error` with the
// same `name` the WebAssembly call gives (`VaultErrorName`, `CryptoErrorName`).

import type { Unlocked, VaultEdit, VaultHeader, VaultKeys } from "@taskies/wasm/crypto";
import { changeVault as changeHere } from "@taskies/wasm/crypto";
import { type Command, type Reply, type Results, run } from "@web/sync/passphrase/protocol";

function send(command: Command): Promise<Reply> {
  // Tests run in Node, which has no Worker: the same call runs on this thread.
  if (typeof Worker === "undefined") return run(command);
  // Rsbuild finds the worker's entry in this literal `new URL(..., import.meta.url)` and emits it
  // as its own same-origin chunk (`static/js/async/passphrase.*.js`), which loads the WebAssembly.
  const worker = new Worker(new URL("@web/sync/passphrase/worker.ts", import.meta.url), {
    type: "module",
    name: "passphrase",
  });
  return new Promise((resolve) => {
    const settle = (reply: Reply) => {
      worker.terminate();
      resolve(reply);
    };
    const lost = () =>
      settle({ type: "failed", name: "Failed", message: "The passphrase worker stopped." });
    worker.addEventListener("message", (event: MessageEvent<Reply>) => settle(event.data));
    worker.addEventListener("messageerror", lost);
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      lost();
    });
    worker.postMessage(command);
  });
}

async function ask<C extends Command>(command: C): Promise<Results[C["type"]]> {
  const reply = await send(command);
  if (reply.type === "done") return reply.result as Results[C["type"]];
  const error = new Error(reply.message);
  error.name = reply.name;
  throw error;
}

/**
 * The key from the passphrase, worked out in a worker. `seen` is the highest vault epoch this
 * device stored for the account (`null` on a first read); an older header throws `Rollback`.
 */
export function unlockPassphrase(
  header: VaultHeader,
  passphrase: string,
  seen: number | null
): Promise<Unlocked> {
  return ask({ type: "unlock", header, passphrase, seen });
}

/**
 * Turns encryption on, in a worker: a new key, the vault to create sealed for `start`, and the
 * recovery key to show once.
 */
export function createVault(passphrase: string, start: number): Promise<Results["create"]> {
  return ask({ type: "create", passphrase, start });
}

/** A key to replace the account's, made in a worker, and the recovery key to show once. */
export function newKeys(passphrase: string): Promise<Results["replace"]> {
  return ask({ type: "replace", passphrase });
}

/**
 * A sealed change of the vault's slots. One that sets a passphrase runs in a worker; the others
 * (recovery keys, security keys, removals) take no stretching and run here.
 */
export async function changeVault(
  header: VaultHeader,
  keys: VaultKeys,
  edit: VaultEdit,
  seen: number | null
): Promise<Results["change"]> {
  if (!edit.passphrase) return changeHere(header, keys, edit, seen);
  return ask({ type: "change", header, keys, edit, seen });
}

/** The main key of an EteSync account from its salt and password, worked out in a worker. */
export function etesyncKey(salt: string, password: string): Promise<string> {
  return ask({ type: "etesync", salt, password });
}
