// Email sign-in: the API calls, and what the link page keeps and reads.

import { describe, expect, rstest, test } from "@rstest/core";
import { read } from "@web/routes/auth/email";
import { emailStart, emailVerify, rememberEmailDevice } from "@web/sync/auth";
import { EMAIL_KEY, forget, linkToken, mailLink, masked, remember, waiting } from "@web/sync/email";

const SERVER = "https://auth.example";
const MAIL_CODE = "ABCD-EFGH-E35D";

class MapStore {
  readonly items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

function recorder(response: Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return response;
  };
  return { calls, fetcher };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SESSION = {
  data: {
    token: "session-token",
    expiresAt: "2027-01-01T00:00:00Z",
    user: { id: "u1", username: "jane", displayName: "Jane", pending: true },
  },
};

describe("email API", () => {
  test("start sends the trimmed address and captcha, then returns the request and lifetime", async () => {
    const { calls, fetcher } = recorder(
      json({ data: { expiresInSecs: 900, request: "request-1" } }, 202)
    );
    expect(
      await emailStart(SERVER, { email: " jane@example.com ", captcha: "captcha-answer" }, fetcher)
    ).toEqual({ expiresInSecs: 900, request: "request-1" });
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/email/start`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      email: "jane@example.com",
      captcha: "captcha-answer",
    });
  });

  test("verify sends the code or the token and reads a pending account", async () => {
    const code = recorder(json(SESSION));
    const session = await emailVerify(
      SERVER,
      { email: "jane@example.com", code: ` ${MAIL_CODE} `, request: "request-1" },
      code.fetcher
    );
    expect("user" in session && session.user.pending).toBe(true);
    expect(JSON.parse(String(code.calls[0]?.init.body))).toEqual({
      email: "jane@example.com",
      code: "ABCDEFGH",
      request: "request-1",
    });
    const link = recorder(json(SESSION));
    await emailVerify(SERVER, { token: "t".repeat(43) }, link.fetcher);
    expect(JSON.parse(String(link.calls[0]?.init.body))).toEqual({ token: "t".repeat(43) });
  });

  test("a wrong code shows the server's message", async () => {
    const refused = json(
      {
        error: "The code or link is invalid or has expired. Request a new one.",
        code: "INVALID_CODE",
      },
      401
    );
    const { fetcher } = recorder(refused);
    await expect(
      emailVerify(
        SERVER,
        { email: "jane@example.com", code: MAIL_CODE, request: "request-1" },
        fetcher
      )
    ).rejects.toThrow("invalid or has expired");
  });

  test("an incomplete mailed code shows guidance before a request is made", async () => {
    const { calls, fetcher } = recorder(json(SESSION));
    await expect(
      emailVerify(
        SERVER,
        { email: "jane@example.com", code: "ABCD-EFGH", request: "request-1" },
        fetcher
      )
    ).rejects.toThrow("Enter the complete code from the email");
    expect(calls).toHaveLength(0);
  });

  test("a confirmed mail device stays scoped to its own server and address", async () => {
    rstest.stubGlobal("localStorage", new MapStore());
    try {
      const { calls, fetcher } = recorder(
        json({
          data: {
            device: "mail-device",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        })
      );
      await rememberEmailDevice(
        SERVER,
        {
          token: SESSION.data.token,
          user: { ...SESSION.data.user, pending: false, email: "jane@example.com" },
        },
        fetcher
      );
      expect(calls[0]?.url).toBe(`${SERVER}/api/auth/email/device`);
      expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer session-token");
      for (const [server, email, device] of [
        [SERVER, " Jane@example.com ", "mail-device"],
        [SERVER, "other@example.com", undefined],
        ["https://elsewhere.example", "jane@example.com", undefined],
      ] as const) {
        const reply = recorder(json({ data: { expiresInSecs: 900, request: "request-1" } }, 202));
        await emailStart(server, { email }, reply.fetcher);
        expect(JSON.parse(String(reply.calls[0]?.init.body)).device).toBe(device);
      }
    } finally {
      rstest.unstubAllGlobals();
    }
  });
});

describe("link page", () => {
  const intent = { kind: "again", account: "a1" } as const;

  test("remembers the sign-in without secrets until it expires", () => {
    const storage = new MapStore();
    remember(storage, { server: SERVER, email: "jane@example.com", intent, setup: false }, 900, 0);
    const raw = storage.getItem(EMAIL_KEY) ?? "";
    expect(raw).not.toContain("token");
    expect(waiting(storage, 1000)?.server).toBe(SERVER);
    expect(waiting(storage, 900_000)).toBeNull();
    expect(storage.items.has(EMAIL_KEY)).toBe(false);
  });

  test("drops what it cannot read", () => {
    const storage = new MapStore();
    storage.setItem(EMAIL_KEY, "{not json");
    expect(waiting(storage)).toBeNull();
    storage.setItem(EMAIL_KEY, JSON.stringify({ server: SERVER }));
    expect(waiting(storage)).toBeNull();
    expect(storage.items.size).toBe(0);
    remember(storage, { server: SERVER, email: "a@b.co", intent, setup: false }, 60);
    forget(storage);
    expect(storage.items.size).toBe(0);
  });

  test("reads the token from the fragment only", () => {
    const token = "A1b2_C3d4-".repeat(4);
    expect(linkToken(`#token=${token}`)).toBe(token);
    expect(linkToken("")).toBeNull();
    expect(linkToken("#token=short")).toBeNull();
    expect(linkToken("#token=<script>alert(1)</script>xxxxxxxxxxxx")).toBeNull();
  });

  test("continues only for a sign-in this browser started, never a first run", () => {
    const found = { server: SERVER, email: "jane@example.com", intent, setup: false, expiresAt: 1 };
    expect(read("x".repeat(43), found, found.server)).toEqual({ step: "ready", waiting: found });
    expect(read(null, found, found.server).step).toBe("failed");
    expect(read("x".repeat(43), null, found.server).step).toBe("failed");
    expect(read("x".repeat(43), { ...found, setup: true }, found.server).step).toBe("failed");
  });

  test("masks the address it shows", () => {
    expect(masked("jane@example.com")).toBe("j***@example.com");
  });
});

test("mail links match the original server before they are offered", () => {
  const token = "x".repeat(43);
  const storage = new MapStore();
  const server = "https://tasks.example";
  remember(
    storage,
    { server, email: "hello@example.com", intent: { kind: "add", name: "" }, setup: false },
    60
  );
  const found = waiting(storage);
  const get = (search: string) => {
    const link = mailLink({ hash: `#token=${token}`, search });
    return read(link.token, found, link.server).step;
  };
  expect(get(`?server=${encodeURIComponent(server)}`)).toBe("ready");
  expect(get("?server=https://other.example")).toBe("failed");
  expect(get("?server=https://tasks.example&server=https://other.example")).toBe("failed");
  expect(get("")).toBe("failed");
});
