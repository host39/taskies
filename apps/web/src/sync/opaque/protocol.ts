// The messages between the page and the OPAQUE worker (`@web/sync/opaque/worker`), and the worker's
// side of them. The worker holds the password and the client state from `start` to `finish`: the
// page sends the password once and gets back what goes to the server, and with the finish the
// export key that unlocks the vault's password slot (rsauth ADR-016), moved out of the worker
// (transferred, so no copy stays there). A sign-in's worker keeps the password after its finish
// for one `rekey`, a registration of the same password under the server's current setup (rsauth
// ADR-017), until the page terminates it.

import {
  loadCrypto,
  type OpaqueClient,
  type OpaqueFinished,
  type OpaqueSignedIn,
  opaqueLogin,
  opaqueRegistration,
  opaqueRekey,
} from "@taskies/wasm/crypto";

/** A sign-in to the server at an origin (`login`), or a sign-up or new password (`registration`). */
export type OpaqueWork =
  | { kind: "login"; server: string }
  | { kind: "registration"; minLength: number };

/**
 * What the page sends: the password once, then the server's answer; after a sign-in's finish,
 * `rekey` starts a registration of the same password, which the next `finish` completes.
 */
export type Command =
  | { type: "start"; work: OpaqueWork; password: string }
  | { type: "finish"; response: string }
  | { type: "rekey" };

/**
 * What the worker answers: the start's request, the finish's message with the export key and a
 * sign-in's proof for the server, or a failure by name.
 */
export type Reply =
  | { type: "request"; request: string }
  | { type: "message"; message: string; exportKey: Uint8Array; serverProof?: string }
  | { type: "failed"; name: string; message: string };

/** Posts a reply; `transfer` lists the buffers that move with it instead of being copied. */
export type Post = (reply: Reply, transfer?: ArrayBuffer[]) => void;

/** The worker's side: `handle` answers each command once through `post`; `close` frees the state. */
export type Server = { handle(command: Command): Promise<void>; close(): void };

function failed(caught: unknown): Reply {
  if (caught instanceof Error) {
    return { type: "failed", name: caught.name, message: caught.message };
  }
  return { type: "failed", name: "Failed", message: "The password work failed." };
}

/** The OPAQUE clients the worker runs: rsauth's, or stand-ins in tests. */
export type Clients = {
  login(password: string, server: string): OpaqueClient<OpaqueSignedIn>;
  registration(password: string, minLength: number): OpaqueClient;
  rekey(password: string): OpaqueClient;
};

const CLIENTS: Clients = {
  login: opaqueLogin,
  registration: opaqueRegistration,
  rekey: opaqueRekey,
};

export function serve(post: Post, clients: Clients = CLIENTS): Server {
  let client: OpaqueClient<OpaqueFinished | OpaqueSignedIn> | undefined;
  let used = false;
  // A sign-in's password, kept for one rekey once its finish succeeded.
  let kept: string | undefined;
  let finished = false;

  const start = async (work: OpaqueWork, password: string) => {
    if (used) throw new Error("This password flow has already started.");
    used = true;
    await loadCrypto();
    const login = work.kind === "login";
    client = login
      ? clients.login(password, work.server)
      : clients.registration(password, work.minLength);
    if (login) kept = password;
    post({ type: "request", request: client.request });
  };

  const rekey = () => {
    const password = finished ? kept : undefined;
    kept = undefined;
    if (password === undefined || client) {
      throw new Error("Only a finished sign-in can register its password again.");
    }
    client = clients.rekey(password);
    post({ type: "request", request: client.request });
  };

  const finish = (response: string) => {
    const current = client;
    client = undefined;
    if (!current) throw new Error("This password flow has not started.");
    // `finish` releases the WebAssembly state; the password lives on only in this worker's heap,
    // which the page discards when it terminates the worker. A failed sign-in keeps nothing for a
    // rekey. The export key's buffer moves to the page.
    let result: OpaqueFinished | OpaqueSignedIn;
    try {
      result = current.finish(response);
    } catch (caught) {
      kept = undefined;
      throw caught;
    }
    finished = true;
    post({ type: "message", ...result }, [result.exportKey.buffer as ArrayBuffer]);
  };

  return {
    async handle(command) {
      try {
        if (command.type === "start") await start(command.work, command.password);
        else if (command.type === "rekey") rekey();
        else finish(command.response);
      } catch (caught) {
        post(failed(caught));
      }
    },
    close() {
      client?.free();
      client = undefined;
      kept = undefined;
    },
  };
}
