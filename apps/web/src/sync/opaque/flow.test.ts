// The OPAQUE worker protocol: the worker side's answers, and the page's side over a Worker that
// runs it, with the password sent once and the worker terminated when the flow ends.

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { isOpaqueError } from "@taskies/wasm/crypto";
import { opaqueFlow } from "@web/sync/opaque/flow";
import { type Command, type Reply, serve } from "@web/sync/opaque/protocol";
import { loadTestCrypto } from "@web/testing/domain";

const PASSWORD = "correct horse battery";

// The ristretto255 base point: a valid group element for a fake server's messages.
const POINT = Buffer.from("4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY", "base64url");
const ANSWER = Buffer.concat([POINT, POINT]).toString("base64url");

beforeAll(async () => {
  await loadTestCrypto();
});

function replies() {
  const sent: Reply[] = [];
  const moved: ArrayBuffer[] = [];
  const server = serve((reply, transfer) => {
    sent.push(reply);
    moved.push(...(transfer ?? []));
  });
  return { sent, moved, server };
}

describe("worker side", () => {
  test("answers the start with a request and the finish with a record and the export key", async () => {
    const { sent, moved, server } = replies();
    await server.handle({ type: "start", kind: "registration", password: PASSWORD });
    await server.handle({ type: "finish", response: ANSWER });
    expect(sent.map((reply) => reply.type)).toEqual(["request", "message"]);
    expect(JSON.stringify(sent)).not.toContain(PASSWORD);
    const finished = sent[1];
    if (finished?.type !== "message") throw new Error("no message");
    expect(finished.exportKey).toHaveLength(64);
    // The export key's buffer moves to the page, so the worker keeps no copy.
    expect(moved).toEqual([finished.exportKey.buffer]);
  });

  test("reports a short password by name", async () => {
    const { sent, server } = replies();
    await server.handle({ type: "start", kind: "registration", password: "short" });
    expect(sent[0]).toMatchObject({ type: "failed", name: "WeakPassword" });
  });

  test("refuses a finish before the start, a second start, and a second finish", async () => {
    const { sent, server } = replies();
    await server.handle({ type: "finish", response: ANSWER });
    await server.handle({ type: "start", kind: "login", password: PASSWORD });
    await server.handle({ type: "start", kind: "login", password: PASSWORD });
    await server.handle({ type: "finish", response: "AAAA" });
    await server.handle({ type: "finish", response: ANSWER });
    expect(sent.map((reply) => reply.type)).toEqual([
      "failed",
      "request",
      "failed",
      "failed",
      "failed",
    ]);
  });
});

/** A Worker that runs the worker side on this thread, copying messages as `postMessage` does. */
class FakeWorker extends EventTarget {
  static all: FakeWorker[] = [];
  readonly commands: Command[] = [];
  terminated = false;
  private readonly server = serve((reply, transfer) => {
    queueMicrotask(() => {
      if (this.terminated) return;
      const event = new Event("message") as Event & { data: Reply };
      event.data = structuredClone(reply, { transfer });
      this.dispatchEvent(event);
    });
  });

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
}

describe("page side", () => {
  const global = globalThis as { Worker?: unknown };

  afterEach(() => {
    delete global.Worker;
    FakeWorker.all = [];
  });

  test("sends the password once and terminates the worker after the finish", async () => {
    global.Worker = FakeWorker;
    const flow = await opaqueFlow("registration", PASSWORD);
    expect(flow.request.length).toBeGreaterThan(0);
    const finished = await flow.finish(ANSWER);
    expect(finished.message).not.toContain(PASSWORD);
    expect(finished.exportKey).toHaveLength(64);
    const [worker] = FakeWorker.all;
    expect(worker?.commands.map((command) => command.type)).toEqual(["start", "finish"]);
    expect(JSON.stringify(worker?.commands.slice(1))).not.toContain(PASSWORD);
    expect(worker?.terminated).toBe(true);
  });

  test("rethrows a failure by name and terminates the worker", async () => {
    global.Worker = FakeWorker;
    const error = await opaqueFlow("registration", "short").catch((caught) => caught);
    expect(isOpaqueError(error, "WeakPassword")).toBe(true);
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });

  test("close ends a flow whose start failed", async () => {
    global.Worker = FakeWorker;
    const flow = await opaqueFlow("login", PASSWORD);
    flow.close();
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });
});
