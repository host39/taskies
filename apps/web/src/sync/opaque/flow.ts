// The page's side of OPAQUE password work: the client runs in a dedicated worker
// (`@web/sync/opaque/worker`), so the page stays responsive while Argon2id runs. The password
// crosses to the worker once; the messages for the server come back, and with the finish the
// export key (rsauth ADR-016) for the vault's password slot.

import type { OpaqueFinished } from "@taskies/wasm/crypto";
import { type Command, type OpaqueKind, type Reply, serve } from "@web/sync/opaque/protocol";

/**
 * One OPAQUE operation: send `request` with the start, then `finish` with the server's answer and
 * send its `message` with the finish. The `exportKey` it also returns stays in memory: zero it
 * (`fill(0)`) once used, never log or store it. `finish` ends the flow; call `close` instead when
 * the start fails. Failures throw an `Error` whose `name` is an `OpaqueErrorName`
 * (`@taskies/wasm/crypto`).
 */
export type OpaqueFlow = {
  readonly request: string;
  finish(response: string): Promise<OpaqueFinished>;
  close(): void;
};

type Channel = { send(command: Command): void; close(): void };

function channel(receive: (reply: Reply) => void): Channel {
  if (typeof Worker === "undefined") {
    // Tests run in Node, which has no Worker: the same protocol runs on this thread.
    const server = serve(receive);
    return { send: (command) => void server.handle(command), close: () => server.close() };
  }
  // Rsbuild finds the worker's entry in this literal `new URL(..., import.meta.url)` and emits it
  // as its own same-origin chunk (`static/js/async/opaque.*.js`), which loads the WebAssembly.
  const worker = new Worker(new URL("@web/sync/opaque/worker.ts", import.meta.url), {
    type: "module",
    name: "opaque",
  });
  const lost = () =>
    receive({ type: "failed", name: "Failed", message: "The password worker stopped." });
  worker.addEventListener("message", (event: MessageEvent<Reply>) => receive(event.data));
  worker.addEventListener("messageerror", lost);
  worker.addEventListener("error", (event) => {
    event.preventDefault();
    lost();
  });
  return { send: (command) => worker.postMessage(command), close: () => worker.terminate() };
}

function failure(reply: Reply): Error {
  const error = new Error(reply.type === "failed" ? reply.message : "Unexpected worker reply.");
  error.name = reply.type === "failed" ? reply.name : "Failed";
  return error;
}

/** Starts an OPAQUE operation in a new worker: the password goes there, the request comes back. */
export async function opaqueFlow(kind: OpaqueKind, password: string): Promise<OpaqueFlow> {
  let waiting: ((reply: Reply) => void) | undefined;
  const link = channel((reply) => {
    const resolve = waiting;
    waiting = undefined;
    resolve?.(reply);
  });
  const ask = (command: Command) =>
    new Promise<Reply>((resolve) => {
      waiting = resolve;
      link.send(command);
    });
  const started = await ask({ type: "start", kind, password });
  if (started.type !== "request") {
    link.close();
    throw failure(started);
  }
  return {
    request: started.request,
    async finish(response) {
      try {
        const reply = await ask({ type: "finish", response });
        if (reply.type !== "message") throw failure(reply);
        return { message: reply.message, exportKey: reply.exportKey };
      } finally {
        link.close();
      }
    },
    close: () => link.close(),
  };
}
