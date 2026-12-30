import { describe, expect, test } from "@rstest/core";
import { fromBase64, hostFetch, hostInvoke, type Port, toBase64 } from "@web/background/host";
import { NativeStore } from "@web/store/native";

/** A port whose other side answers with `answer` (`+` and JSON, or `-` and a reason). */
function port(answer: (command: string, args: Record<string, unknown>) => string): Port {
  const host: Port = {
    onmessage: null,
    postMessage: (message) => {
      const [id, command = "", args = ""] = message.split("\n");
      const data = `${id}\n${answer(command, JSON.parse(args))}`;
      queueMicrotask(() => host.onmessage?.({ data }));
    },
  };
  return host;
}

describe("hostInvoke", () => {
  test("answers each call with its own result or error", async () => {
    const invoke = hostInvoke(
      port((command, args) => (command === "echo" ? `+${JSON.stringify(args)}` : "-Not here.\nNo."))
    );
    const calls = [invoke("echo", { text: "a\nb" }), invoke("other"), invoke("echo", { n: 2 })];
    expect(await Promise.allSettled(calls)).toMatchObject([
      { value: { text: "a\nb" } },
      { reason: new Error("Not here.\nNo.") },
      { value: { n: 2 } },
    ]);
  });

  test("keeps the bytes of files through the store", async () => {
    const files = new Map<unknown, unknown>();
    const store = new NativeStore(
      hostInvoke(
        port((command, { id, bytes }) => {
          if (command === "blob_put") {
            files.set(id, bytes);
            return "+true";
          }
          return `+${JSON.stringify(files.get(id) ?? null)}`;
        })
      )
    );
    const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => index % 256);
    await store.putBlob({ id: "file", bytes: new Blob([bytes]) });
    const file = await store.getBlob("file");
    expect(new Uint8Array((await file?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(bytes);
    expect(await store.getBlob("other")).toBeUndefined();
  });
});

describe("hostFetch", () => {
  test("sends the request through the app and answers like fetch", async () => {
    const calls: Record<string, unknown>[] = [];
    const fetcher = hostFetch(
      hostInvoke(
        port((command, args) => {
          calls.push({ command, ...args });
          const body = toBase64(new TextEncoder().encode('{"seq":4}'));
          const url = "https://tasks.example.com/moved";
          return `+${JSON.stringify({ status: 200, url, headers: [["etag", "x"]], body })}`;
        })
      )
    );
    const response = await fetcher("https://tasks.example.com/api/v1/sync", {
      method: "POST",
      headers: { Authorization: "Bearer token" },
      body: "héllo",
    });
    expect(calls).toMatchObject([
      { command: "fetch", method: "POST", url: "https://tasks.example.com/api/v1/sync" },
    ]);
    expect(calls[0]?.headers).toContainEqual(["authorization", "Bearer token"]);
    expect(new TextDecoder().decode(fromBase64(String(calls[0]?.body)))).toBe("héllo");
    expect(response.url).toBe("https://tasks.example.com/moved");
    expect(response.headers.get("etag")).toBe("x");
    expect(await response.json()).toEqual({ seq: 4 });
  });

  test("takes answers without a body and stops waiting when aborted", async () => {
    const empty = { status: 204, url: "https://dav.example.com/", headers: [], body: "" };
    const quick = hostFetch(hostInvoke(port(() => `+${JSON.stringify(empty)}`)));
    expect((await quick("https://dav.example.com/", { method: "DELETE" })).status).toBe(204);

    const silent = hostFetch(hostInvoke({ onmessage: null, postMessage: () => undefined }));
    const stop = new AbortController();
    const waiting = silent("https://dav.example.com/", { signal: stop.signal });
    setTimeout(() => stop.abort(new Error("Stopped.")), 5);
    await expect(waiting).rejects.toThrow("Stopped.");
  });
});
