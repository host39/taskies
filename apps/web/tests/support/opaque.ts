// Stand-ins for OPAQUE password work in tests: a Worker that runs the worker side on this thread,
// and clients for it. The tests have no OPAQUE server, so a stand-in sign-in always proves the
// password; registrations run rsauth's real client.

import {
  type OpaqueClient,
  type OpaqueSignedIn,
  opaqueRegistration,
  opaqueRekey,
} from "@taskies/wasm/crypto";
import { type Clients, type Command, type Reply, serve } from "@web/sync/opaque/protocol";

/**
 * A sign-in client that always proves the password, with the export key 64 bytes of 1, and
 * rsauth's real registration; both record the passwords they were given.
 */
export function standIns() {
  const passwords: string[] = [];
  const clients: Clients = {
    login(password, server): OpaqueClient<OpaqueSignedIn> {
      passwords.push(password);
      return {
        request: "credential-request",
        finish: () => ({
          message: "finalization",
          exportKey: new Uint8Array(64).fill(1),
          serverProof: `proof for ${server}`,
        }),
        free: () => undefined,
      };
    },
    registration(password, minLength) {
      passwords.push(password);
      return opaqueRegistration(password, minLength);
    },
    rekey(password) {
      passwords.push(password);
      return opaqueRekey(password);
    },
  };
  return { passwords, clients };
}

/** A Worker that runs the worker side on this thread, copying messages as `postMessage` does. */
export class FakeWorker extends EventTarget {
  static all: FakeWorker[] = [];
  /** The clients of the next workers; rsauth's when unset. */
  static clients: Clients | undefined;
  readonly commands: Command[] = [];
  terminated = false;
  private readonly server = serve((reply, transfer) => {
    queueMicrotask(() => {
      if (this.terminated) return;
      const event = new Event("message") as Event & { data: Reply };
      event.data = structuredClone(reply, { transfer });
      this.dispatchEvent(event);
    });
  }, FakeWorker.clients);

  constructor() {
    super();
    FakeWorker.all.push(this);
  }

  postMessage(command: Command) {
    this.commands.push(structuredClone(command));
    void this.server.handle(structuredClone(command));
  }

  terminate() {
    this.terminated = true;
    this.server.close();
  }

  /** Runs the next workers with `clients` (`undefined`: rsauth's). */
  static install(clients?: Clients) {
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
    FakeWorker.clients = clients;
  }

  /** Removes the fake: the flows run on this thread again. */
  static reset() {
    delete (globalThis as { Worker?: unknown }).Worker;
    FakeWorker.all = [];
    FakeWorker.clients = undefined;
  }
}
