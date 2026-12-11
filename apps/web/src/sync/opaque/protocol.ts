// The messages between the page and the OPAQUE worker (`@web/sync/opaque/worker`), and the worker's
// side of them. The worker holds the password and the client state from `start` to `finish`: the
// page sends the password once and gets back what goes to the server, and with the finish the
// export key that unlocks the vault's password slot (rsauth ADR-016), moved out of the worker
// (transferred, so no copy stays there).

import {
  loadCrypto,
  type OpaqueClient,
  opaqueLogin,
  opaqueRegistration,
} from "@taskies/wasm/crypto";

/** A sign-in (`login`), or a sign-up or new password (`registration`). */
export type OpaqueKind = "login" | "registration";

/** What the page sends: the password once, then the server's answer. */
export type Command =
  | { type: "start"; kind: OpaqueKind; password: string }
  | { type: "finish"; response: string };

/**
 * What the worker answers: the start's request, the finish's message with the export key, or a
 * failure by name.
 */
export type Reply =
  | { type: "request"; request: string }
  | { type: "message"; message: string; exportKey: Uint8Array }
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

export function serve(post: Post): Server {
  let client: OpaqueClient | undefined;
  let used = false;
  return {
    async handle(command) {
      try {
        if (command.type === "start") {
          if (used) throw new Error("This password flow has already started.");
          used = true;
          await loadCrypto();
          const start = command.kind === "login" ? opaqueLogin : opaqueRegistration;
          client = start(command.password);
          post({ type: "request", request: client.request });
          return;
        }
        const current = client;
        client = undefined;
        if (!current) throw new Error("This password flow has not started.");
        // `finish` releases the WebAssembly state; the password lives on only in this worker's
        // heap, which the page discards when it terminates the worker. The export key's buffer
        // moves to the page.
        const { message, exportKey } = current.finish(command.response);
        post({ type: "message", message, exportKey }, [exportKey.buffer as ArrayBuffer]);
      } catch (caught) {
        post(failed(caught));
      }
    },
    close() {
      client?.free();
      client = undefined;
    },
  };
}
