import { afterEach, beforeEach, expect, rs, test } from "@rstest/core";
import { ServerBackups } from "@web/sync/backups";
import { TaskiesAdapter } from "@web/sync/taskies";
import type { FileInput } from "@web/sync/types";

const server = "https://tasks.example";
const slow = 31_000;
const backup = {
  id: "backup",
  createdAt: 1,
  size: 2,
  counts: { tasks: 1 },
  trigger: "manual",
  encrypted: true,
};

beforeEach(() => {
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // Node's native AbortSignal timer is independent of the test clock.
  rs.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Deadline expired", "TimeoutError")), ms);
    return controller.signal;
  });
});

afterEach(() => {
  rs.restoreAllMocks();
  rs.useRealTimers();
});

function delayed<T>(value: T, signal?: AbortSignal | null): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(value);
    }, slow);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

test("a Taskies attachment can finish uploading and downloading after 30 seconds", async () => {
  const input: FileInput = {
    account: {
      id: "taskies",
      name: "Taskies",
      kind: "taskies",
      url: server,
      username: "test",
      state: {},
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    secret: "token",
  };
  const bytes = new TextEncoder().encode("saved file");
  const files = new TaskiesAdapter(async (_, init) => {
    if (init?.method === "PUT") {
      return delayed(new Response(null, { status: 204 }), init.signal);
    }
    const body = new ReadableStream<Uint8Array>({
      async start(stream) {
        stream.enqueue(await delayed(bytes, init?.signal));
        stream.close();
      },
    });
    return new Response(body);
  }).files;
  await expectSlowSuccess(
    Promise.all([
      files.put(input, "attachment", new Blob([bytes])),
      files.get(input, "attachment").then((file) => file?.text()),
    ]),
    [true, "saved file"]
  );
});

test("manual backup and restore can finish after 30 seconds", async () => {
  const restored = { undo: backup, written: 1, deleted: 0 };
  const client = new ServerBackups(server, "token", async (input, init) =>
    delayed(
      String(input).endsWith("/restore")
        ? Response.json({ data: restored })
        : Response.json({ data: backup }, { status: 201 }),
      init?.signal
    )
  );
  await expectSlowSuccess(Promise.all([client.backUp(), client.restore(backup.id)]), [
    backup,
    restored,
  ]);
});

async function expectSlowSuccess(operation: Promise<unknown>, value: unknown): Promise<void> {
  await Promise.all([expect(operation).resolves.toEqual(value), rs.advanceTimersByTimeAsync(slow)]);
}

test("ordinary backup requests still time out after 30 seconds", async () => {
  const client = new ServerBackups(server, "token", async (_, init) =>
    delayed(Response.json({}), init?.signal)
  );
  await Promise.all([
    expect(client.overview()).rejects.toThrow("The server cannot be reached."),
    rs.advanceTimersByTimeAsync(30_000),
  ]);
});

test.each([408, 503])("shows the right restore result for HTTP %s", async (status) => {
  const client = new ServerBackups(server, "token", async () =>
    Response.json({ error: "Restore service unavailable" }, { status })
  );
  await expect(client.restore(backup.id)).rejects.toThrow(
    status === 408 ? "The restore result could not be confirmed" : "Restore service unavailable"
  );
});
