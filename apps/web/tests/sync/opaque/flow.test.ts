// The OPAQUE worker protocol: the worker side's answers, and the page's side over a Worker that
// runs it, with the password sent once and the worker terminated when the flow ends. A sign-in's
// worker registers the same password once more for a rekey (rsauth ADR-017).

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { isOpaqueError } from "@taskies/wasm/crypto";
import { loadTestCrypto } from "@test/domain";
import { FakeWorker, standIns } from "@test/opaque";
import { opaqueFlow } from "@web/sync/opaque/flow";
import { type Clients, type Reply, serve } from "@web/sync/opaque/protocol";

const PASSWORD = "correct horse battery";
const LOGIN = { kind: "login", server: "https://tasks.example.com" } as const;

// The ristretto255 base point: a valid group element for a fake server's messages.
const POINT = Buffer.from("4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY", "base64url");
const ANSWER = Buffer.concat([POINT, POINT]).toString("base64url");

beforeAll(async () => {
  await loadTestCrypto();
});

function replies(clients?: Clients) {
  const sent: Reply[] = [];
  const moved: ArrayBuffer[] = [];
  const server = serve((reply, transfer) => {
    sent.push(reply);
    moved.push(...(transfer ?? []));
  }, clients);
  return { sent, moved, server };
}

describe("worker side", () => {
  test("answers the start with a request and the finish with a record and the export key", async () => {
    const { sent, moved, server } = replies();
    await server.handle({
      type: "start",
      work: { kind: "registration", minLength: 15 },
      password: PASSWORD,
    });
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
    await server.handle({
      type: "start",
      work: { kind: "registration", minLength: 15 },
      password: "short",
    });
    expect(sent[0]).toMatchObject({ type: "failed", name: "WeakPassword" });
  });

  test("refuses a finish before the start, a second start, and a second finish", async () => {
    const { sent, server } = replies();
    await server.handle({ type: "finish", response: ANSWER });
    await server.handle({ type: "start", work: LOGIN, password: PASSWORD });
    await server.handle({ type: "start", work: LOGIN, password: PASSWORD });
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

  test("a rekey preserves an existing password below the current signup minimum", async () => {
    const oldPassword = "old-password";
    const { passwords, clients } = standIns();
    const { sent, moved, server } = replies(clients);
    await server.handle({ type: "start", work: LOGIN, password: oldPassword });
    await server.handle({ type: "finish", response: "credential-response" });
    await server.handle({ type: "rekey" });
    await server.handle({ type: "finish", response: ANSWER });
    await server.handle({ type: "rekey" });
    expect(sent.map((reply) => reply.type)).toEqual([
      "request",
      "message",
      "request",
      "message",
      "failed",
    ]);
    expect(passwords).toEqual([oldPassword, oldPassword]);
    expect(JSON.stringify(sent)).not.toContain(oldPassword);
    const record = sent[3];
    if (record?.type !== "message") throw new Error("no record");
    expect(record.exportKey).toHaveLength(64);
    expect(moved).toContain(record.exportKey.buffer);
  });

  test("refuses a rekey before the finish, after a failed one, and after a registration", async () => {
    const early = replies();
    await early.server.handle({ type: "start", work: LOGIN, password: PASSWORD });
    await early.server.handle({ type: "rekey" });
    expect(early.sent.map((reply) => reply.type)).toEqual(["request", "failed"]);

    const wrong = replies();
    await wrong.server.handle({ type: "start", work: LOGIN, password: PASSWORD });
    await wrong.server.handle({ type: "finish", response: "AAAA" });
    await wrong.server.handle({ type: "rekey" });
    expect(wrong.sent.map((reply) => reply.type)).toEqual(["request", "failed", "failed"]);

    const signUp = replies();
    await signUp.server.handle({
      type: "start",
      work: { kind: "registration", minLength: 15 },
      password: PASSWORD,
    });
    await signUp.server.handle({ type: "finish", response: ANSWER });
    await signUp.server.handle({ type: "rekey" });
    expect(signUp.sent.map((reply) => reply.type)).toEqual(["request", "message", "failed"]);
  });
});

describe("page side", () => {
  const global = globalThis as { Worker?: unknown };

  afterEach(() => {
    delete global.Worker;
    FakeWorker.all = [];
    FakeWorker.clients = undefined;
  });

  test("sends the password once and terminates the worker after the finish", async () => {
    global.Worker = FakeWorker;
    const flow = await opaqueFlow({ kind: "registration", minLength: 15 }, PASSWORD);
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
    const error = await opaqueFlow({ kind: "registration", minLength: 15 }, "short").catch(
      (caught) => caught
    );
    expect(isOpaqueError(error, "WeakPassword")).toBe(true);
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });

  test("close ends a flow whose start failed", async () => {
    global.Worker = FakeWorker;
    const flow = await opaqueFlow(LOGIN, PASSWORD);
    flow.close();
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });

  test("close settles an operation that waits for the worker", async () => {
    global.Worker = FakeWorker;
    FakeWorker.clients = standIns().clients;
    const flow = await opaqueFlow(LOGIN, PASSWORD);
    const finishing = flow.finish("credential-response");
    flow.close();
    const error = await finishing.catch((caught) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("Failed");
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });

  test("a sign-in keeps its worker for one registration of the same password", async () => {
    global.Worker = FakeWorker;
    FakeWorker.clients = standIns().clients;
    const flow = await opaqueFlow(LOGIN, PASSWORD);
    const signed = await flow.finish("credential-response");
    expect(signed.exportKey).toHaveLength(64);
    expect(signed.serverProof).toBe(`proof for ${LOGIN.server}`);
    const [worker] = FakeWorker.all;
    expect(worker?.terminated).toBe(false);

    const registration = await flow.again();
    expect(registration.request.length).toBeGreaterThan(0);
    const record = await registration.finish(ANSWER);
    expect(record.exportKey).toHaveLength(64);
    expect(worker?.terminated).toBe(true);
    expect(worker?.commands.map((command) => command.type)).toEqual([
      "start",
      "finish",
      "rekey",
      "finish",
    ]);
    expect(JSON.stringify(worker?.commands.slice(1))).not.toContain(PASSWORD);
  });

  test("close ends a sign-in's worker, and nothing runs after it", async () => {
    global.Worker = FakeWorker;
    FakeWorker.clients = standIns().clients;
    const flow = await opaqueFlow(LOGIN, PASSWORD);
    await flow.finish("credential-response");
    flow.close();
    expect(FakeWorker.all[0]?.terminated).toBe(true);
    await expect(flow.again()).rejects.toThrow("This password flow has ended.");
  });
});
