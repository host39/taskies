// The page's side of OPAQUE password work: the client runs in a dedicated worker
// (`@web/sync/opaque/worker`), so the page stays responsive while Argon2id runs. The password
// crosses to the worker once; the messages for the server come back, and with the finish the
// export key (rsauth ADR-016) for the vault's password slot. After a sign-in, the same worker
// can register the password again under the server's current setup (rsauth ADR-017).

import type { OpaqueFinished } from "@taskies/wasm/crypto";
import { type Command, type OpaqueWork, type Reply, serve } from "@web/sync/opaque/protocol";

/** What a finish gives; a sign-in also its `serverProof` for the server it was started for. */
export type OpaqueResult = OpaqueFinished & { serverProof?: string };

/**
 * One OPAQUE operation: send `request` with the start, then `finish` with the server's answer and
 * send its `message` (and the `serverProof`) with the finish. The `exportKey` it also returns stays in memory: zero it
 * (`fill(0)`) once used, never log or store it. A registration's `finish` ends the flow. A
 * sign-in's `finish` leaves the worker holding the password, for one `again` if the server asks
 * for it: call `again` or `close` right after the server's answer to the finish. Call `close`
 * when the start fails. Failures throw an `Error` whose `name` is an `OpaqueErrorName`
 * (`@taskies/wasm/crypto`), and end the flow.
 */
export type OpaqueFlow = {
  readonly request: string;
  finish(response: string): Promise<OpaqueResult>;
  /**
   * After a sign-in's `finish`: a registration of the same password in the same worker (the
   * rekey of rsauth ADR-017), without asking for it again. Its `finish` ends the flow.
   */
  again(): Promise<OpaqueFlow>;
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
export async function opaqueFlow(work: OpaqueWork, password: string): Promise<OpaqueFlow> {
  let waiting: ((reply: Reply) => void) | undefined;
  let closed = false;
  const link = channel((reply) => {
    const resolve = waiting;
    waiting = undefined;
    resolve?.(reply);
  });
  const close = () => {
    closed = true;
    link.close();
    // A terminated worker never answers: settle what waits for it.
    const resolve = waiting;
    waiting = undefined;
    resolve?.({ type: "failed", name: "Failed", message: "This password flow has ended." });
  };
  const ask = (command: Command) =>
    new Promise<Reply>((resolve) => {
      // A terminated worker never answers.
      if (closed) {
        resolve({ type: "failed", name: "Failed", message: "This password flow has ended." });
        return;
      }
      waiting = resolve;
      link.send(command);
    });
  const operation = (current: OpaqueWork["kind"], request: string): OpaqueFlow => ({
    request,
    async finish(response) {
      let kept = false;
      try {
        const reply = await ask({ type: "finish", response });
        if (reply.type !== "message") throw failure(reply);
        kept = current === "login";
        const { message, exportKey, serverProof } = reply;
        return { message, exportKey, serverProof };
      } finally {
        if (!kept) close();
      }
    },
    async again() {
      const started = await ask({ type: "rekey" });
      if (started.type !== "request") {
        close();
        throw failure(started);
      }
      return operation("registration", started.request);
    },
    close,
  });
  const started = await ask({ type: "start", work, password });
  if (started.type !== "request") {
    close();
    throw failure(started);
  }
  return operation(work.kind, started.request);
}
