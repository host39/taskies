import { describe, expect, it } from "@rstest/core";
import { describeCounts, describeSize, ServerBackups, toClock, toMinute } from "@web/sync/backups";

const info = {
  id: "b1",
  createdAt: 1,
  size: 2048,
  counts: { tasks: 2 },
  trigger: "manual",
  encrypted: false,
};

describe("server backups", () => {
  it("converts times of day", () => {
    expect(toClock(0)).toBe("00:00");
    expect(toClock(9 * 60 + 5)).toBe("09:05");
    expect(toMinute("23:59")).toBe(1439);
  });

  it("describes counts and sizes", () => {
    expect(describeCounts({ tasks: 1, projects: 2 })).toBe("1 task, 2 projects, 0 attachments");
    expect(describeSize(512)).toBe("512 B");
    expect(describeSize(2048)).toBe("2.0 KB");
    expect(describeSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  it("calls the API with the account's token", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ data: info }), { status: 201 });
    }) as typeof fetch;
    const client = new ServerBackups("https://tasks.example/", "token-1", fetcher);
    await expect(client.backUp()).resolves.toEqual(info);
    expect(calls[0]?.url).toBe("https://tasks.example/api/v1/backups");
    expect(calls[0]?.init?.method).toBe("POST");
    const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe("Bearer token-1");
  });

  it("requests deletion only for the signed-in account on explicit cleanup", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const overview = {
      enabled: true,
      settings: { schedule: "off", minute: 0, weekday: 0, zone: "UTC", keep: 7 },
      nextAt: null,
      failedAt: null,
      error: null,
      maxKeep: 10,
      backups: [{ ...info, id: "sealed", encrypted: true }],
    };
    let current = { ...overview, backups: [...overview.backups, info] };
    const client = new ServerBackups("https://tasks.example", "token-1", async (input, init) => {
      calls.push({ url: String(input), init });
      if (init?.method === "DELETE") current = overview;
      return Response.json({ data: current });
    });
    expect((await client.overview()).backups).toHaveLength(2);
    expect(calls.map((call) => call.init?.method)).toEqual(["GET"]);
    await expect(client.deleteReadable()).resolves.toEqual(overview);
    await expect(client.overview()).resolves.toEqual(overview);
    expect(calls[1]?.url).toBe("https://tasks.example/api/v1/backups/readable");
    expect(calls[1]?.init?.method).toBe("DELETE");
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe("Bearer token-1");
  });

  it("shows the server's error message", async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ error: "Try again later.", code: "BACKUP_RATE_LIMITED" }), {
        status: 429,
      })) as typeof fetch;
    const client = new ServerBackups("https://tasks.example", "t", fetcher);
    await expect(client.backUp()).rejects.toThrow("Try again later.");
  });
});
