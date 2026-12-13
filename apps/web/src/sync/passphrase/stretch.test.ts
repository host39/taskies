// Passphrase work off the page's thread: each call runs in a worker of its own, answers with the
// WebAssembly call's result or its failure by name, and the worker is terminated with the answer.

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { isVaultError } from "@taskies/wasm/crypto";
import { type Command, type Reply, run } from "@web/sync/passphrase/protocol";
import { changeVault, createVault, unlockPassphrase } from "@web/sync/passphrase/stretch";
import { loadTestCrypto } from "@web/testing/domain";

const PASSPHRASE = "a long enough passphrase";

beforeAll(async () => {
  await loadTestCrypto();
});

/** A Worker that runs the worker side on this thread, copying messages as `postMessage` does. */
class FakeWorker extends EventTarget {
  static all: FakeWorker[] = [];
  readonly commands: Command[] = [];
  terminated = false;

  constructor() {
    super();
    FakeWorker.all.push(this);
  }

  postMessage(command: Command) {
    this.commands.push(structuredClone(command));
    void run(structuredClone(command)).then((reply) => {
      if (this.terminated) return;
      const event = new Event("message") as Event & { data: Reply };
      event.data = structuredClone(reply);
      this.dispatchEvent(event);
    });
  }

  terminate() {
    this.terminated = true;
  }
}

function header(vault: Awaited<ReturnType<typeof createVault>>["vault"]) {
  return { ...vault, epoch: vault.epoch ?? 1 };
}

describe("passphrase work", () => {
  afterEach(() => {
    delete (globalThis as { Worker?: unknown }).Worker;
    FakeWorker.all = [];
  });

  test("makes a vault and unlocks it, one terminated worker per call", async () => {
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
    const made = await createVault(PASSPHRASE, 1);
    const opened = await unlockPassphrase(header(made.vault), PASSPHRASE, null);
    expect(opened.keys).toEqual(made.keys);
    expect(FakeWorker.all.map((worker) => worker.commands[0]?.type)).toEqual(["create", "unlock"]);
    expect(FakeWorker.all.every((worker) => worker.terminated)).toBe(true);
  });

  test("rethrows a failure by name", async () => {
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
    const made = await createVault(PASSPHRASE, 1);
    const error = await unlockPassphrase(header(made.vault), "the wrong passphrase", null).catch(
      (caught) => caught
    );
    expect(isVaultError(error, "WrongSecret")).toBe(true);
    expect(FakeWorker.all[1]?.terminated).toBe(true);
  });

  test("a new passphrase goes to a worker, other changes stay on this thread", async () => {
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
    const made = await createVault(PASSPHRASE, 1);
    const vault = header(made.vault);
    const changed = await changeVault(vault, made.keys, { passphrase: "another passphrase" }, 1);
    expect(changed.header.epoch).toBe(2);
    await changeVault(vault, made.keys, { newRecovery: true }, 1);
    expect(FakeWorker.all.map((worker) => worker.commands[0]?.type)).toEqual(["create", "change"]);
    const opened = await unlockPassphrase(changed.header, "another passphrase", 1);
    expect(opened.keys).toEqual(made.keys);
  });

  test("runs on this thread without Worker", async () => {
    const made = await createVault(PASSPHRASE, 1);
    const opened = await unlockPassphrase(header(made.vault), PASSPHRASE, null);
    expect(opened.keys.kid).toBe(made.keys.kid);
  });
});
