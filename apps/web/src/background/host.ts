// The Android app's background page (`docs/sync.md`, "Android Background Sync"): the web app in a
// web view without a window, loaded by `SyncPage.kt` while the app is closed. Tauri is not
// running there, so its commands go over a message port to `SyncPage.kt` and
// `packages/native/src/headless.rs`. A message is the call's number, the command and its
// arguments as JSON, one per line; the answer is the number, then `+` and JSON or `-` and why it
// failed. Bytes travel in base64.

import type { Invoke } from "@web/store/native";

export type Port = {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
};

/** The port of the background page; undefined everywhere else. */
export function hostPort(): Port | undefined {
  return (globalThis as { taskiesHost?: Port }).taskiesHost;
}

type Waiting = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const CHUNK = 0x8000;

/** The flag `blob_get` puts before the bytes. */
const NONE = new Uint8Array([0]);
const SOME = new Uint8Array([1]);

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Tauri's `invoke` over the port. */
export function hostInvoke(port: Port): Invoke {
  const waiting = new Map<string, Waiting>();
  let last = 0;
  port.onmessage = ({ data }) => {
    const end = data.indexOf("\n");
    const id = data.slice(0, end);
    const call = waiting.get(id);
    waiting.delete(id);
    const answer = data.slice(end + 2);
    if (data[end + 1] === "+") call?.resolve(JSON.parse(answer));
    else call?.reject(new Error(answer));
  };
  const send = (command: string, args: unknown = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const id = String(++last);
      waiting.set(id, { resolve, reject });
      port.postMessage(`${id}\n${command}\n${JSON.stringify(args)}`);
    });
  const invoke = async (
    command: string,
    args?: Record<string, unknown> | ArrayBuffer | Uint8Array,
    options?: { headers: Record<string, string> }
  ) => {
    if (command === "blob_put") {
      const bytes = toBase64(args as Uint8Array);
      return send(command, {
        id: options?.headers["x-blob-id"],
        batch: options?.headers["x-blob-batch"],
        expectedChecksum: options?.headers["x-blob-checksum"],
        bytes,
      });
    }
    if (command === "blob_get") {
      // As in the app: a flag byte, then the bytes.
      const bytes = (await send(command, args)) as string | null;
      return new Blob(bytes === null ? [NONE] : [SOME, fromBase64(bytes)]).arrayBuffer();
    }
    return send(command, args);
  };
  return invoke as Invoke;
}

type Fetched = { status: number; url: string; headers: [string, string][]; body: string };

/** Statuses whose responses have no body. */
const EMPTY = new Set([204, 205, 304]);

/** `fetch` through the app, like the HTTP plugin's. */
export function hostFetch(invoke: Invoke): typeof fetch {
  return async (input, init) => {
    const { maxRedirections } = (init ?? {}) as { maxRedirections?: number };
    const request = new Request(input, init);
    const { signal } = request;
    const body = new Uint8Array(await request.arrayBuffer());
    signal.throwIfAborted();
    const canceled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const sent = invoke<Fetched>("fetch", {
      method: request.method,
      url: request.url,
      headers: [...request.headers],
      body: body.length ? toBase64(body) : null,
      maxRedirections,
    });
    const { status, url, headers, body: answer } = await Promise.race([sent, canceled]);
    const response = new Response(EMPTY.has(status) ? null : fromBase64(answer), {
      status,
      headers,
    });
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
}
