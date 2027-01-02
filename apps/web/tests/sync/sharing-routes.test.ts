import { describe, expect, test } from "@rstest/core";
import { loadTestCrypto } from "@test/domain";
import { SharingRoutes } from "@web/sync/groups";
import { Sharing } from "@web/sync/shares";
import type { Fetch, VaultInput } from "@web/sync/types";
import { refused } from "@web/sync/vault";

const input = {
  account: { id: "a", kind: "taskies", url: "https://tasks.example.com" },
  secret: "token",
} as VaultInput;

describe("RSAuth sharing routes", () => {
  test("reads a page and treats a missing individual group as absent", async () => {
    const history = crypto.randomUUID();
    const group = crypto.randomUUID();
    const page = {
      history,
      kid: "a2V5",
      position: 8,
      revision: 1,
      more: false,
      groups: [],
      gone: [group],
    };
    const requests: string[] = [];
    const routes = new SharingRoutes(async (url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      expect(init?.method).toBe("GET");
      requests.push(url);
      return requests.length === 1
        ? Response.json({ data: page })
        : new Response(null, { status: 404 });
    });

    expect(await routes.page(input, "since=4&seen=7")).toEqual(page);
    expect(await routes.readGroup(input, group, 3)).toBeUndefined();
    expect(requests).toEqual([
      "https://tasks.example.com/api/auth/sharing/groups?since=4&seen=7",
      `https://tasks.example.com/api/auth/sharing/groups/${group}?from=3`,
    ]);
  });

  test("reads group history through both continuation cursors", async () => {
    await loadTestCrypto();
    const id = crypto.randomUUID();
    const first = { header: "b2xk", signature: "c2ln" };
    const second = { header: "bmV3", signature: "c2ln" };
    const earlier = { kid: "b2xk", nextKid: "bmV3", wrap: "d3JhcA" };
    const group = { id, members: [], accepted: true };
    const responses = [
      { ...group, headers: [first], past: [], accepted: false, rest: { from: 4, past: 0 } },
      { ...group, headers: [second], past: [], rest: { from: 5, past: 1 } },
      { ...group, headers: [], past: [earlier] },
    ];
    const queries: string[] = [];
    const routes = new SharingRoutes(async (url) => {
      queries.push(new URL(url).search);
      return Response.json({ data: responses.shift() });
    });

    expect(await routes.readGroup(input, id, 3)).toEqual({
      ...group,
      headers: [first, second],
      past: [earlier],
    });
    expect(queries).toEqual(["?from=3", "?from=4&past=0", "?from=5&past=1"]);
  });

  test("refuses a continuation that does not advance", async () => {
    const id = crypto.randomUUID();
    const data = {
      id,
      headers: [],
      past: [],
      members: [],
      accepted: true,
      rest: { from: 4, past: 0 },
    };
    let reads = 0;
    const routes = new SharingRoutes(async () => {
      reads++;
      return Response.json({ data });
    });

    await expect(routes.readGroup(input, id, 3)).rejects.toThrow();
    expect(reads).toBe(2);
  });

  test("looks up people in bounded batches and returns only the accounts that have keys", async () => {
    const accounts = Array.from({ length: 101 }, () => crypto.randomUUID());
    const publicKey = { scheme: "sharing-v1", encryption: "ZW5j", signing: "c2ln" };
    const batches: string[][] = [];
    const fetcher: Fetch = async (url, init) => {
      expect(url).toBe("https://tasks.example.com/api/auth/sharing/people");
      expect(init?.method).toBe("POST");
      const { accounts: batch } = JSON.parse(String(init?.body)) as { accounts: string[] };
      batches.push(batch);
      return Response.json({ items: [{ account: batch[0], publicKey }], total: 1 });
    };
    const routes = new SharingRoutes(fetcher);

    expect(await routes.people(input, accounts)).toEqual([
      { account: accounts[0], publicKey },
      { account: accounts[100], publicKey },
    ]);
    expect(batches).toEqual([accounts.slice(0, 100), accounts.slice(100)]);
    expect(await routes.people(input, [])).toEqual([]);
    expect(batches).toHaveLength(2);
  });

  test("returns the committed batch receipt and preserves a conflict code for replanning", async () => {
    const receipt = { history: crypto.randomUUID(), position: 9, revision: 2 };
    const body = { proof: "cHJvb2Y", delete: [crypto.randomUUID()] };
    let conflicted = false;
    const routes = new SharingRoutes(async (url, init) => {
      expect(url).toBe("https://tasks.example.com/api/v1/lists/keys");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ keys: body });
      if (conflicted)
        return Response.json(
          { error: "State changed.", code: "SHARING_CONFLICT" },
          { status: 409 }
        );
      conflicted = true;
      return Response.json({ data: receipt });
    });

    expect(await routes.changes(input, body)).toEqual(receipt);
    const error = await routes.changes(input, body).catch((failure: unknown) => failure);
    expect(refused(error, "SHARING_CONFLICT")).toBe(true);
  });
});

describe("Taskies sharing routes", () => {
  test.each(["{}", "<html>Unexpected proxy page</html>"])(
    "reports a readable error for an unexpected successful answer %s",
    async (body) => {
      const sharing = new Sharing(input.account.url, "token", async () => new Response(body));
      await expect(sharing.members("list")).rejects.toMatchObject({
        name: "SyncError",
        message: "The server sent an answer this app does not understand.",
      });
    }
  );

  test("declines all invitations in one authenticated account request", async () => {
    const sharing = new Sharing(input.account.url, "token", async (url, init) => {
      expect(new URL(url).pathname).toBe("/api/v1/invitations");
      expect(init?.method).toBe("DELETE");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      return new Response(null, { status: 204 });
    });

    await expect(sharing.declineAll()).resolves.toBeUndefined();
  });

  test("requires a current membership to authorize comparison of lists", async () => {
    const owner = { id: "owner", name: "Owner", role: "owner", joined: true, you: false };
    const caller = { id: "caller", name: "Caller", role: "viewer", joined: true, you: true };
    const sharing = new Sharing(input.account.url, "token", async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/missing/members")) return new Response(null, { status: 404 });
      if (path.endsWith("/unavailable/members")) return new Response(null, { status: 503 });
      const joined = path.endsWith("/joined/members");
      return Response.json({ items: [owner, { ...caller, joined }], total: 2 });
    });

    expect(await sharing.role("joined")).toBe("viewer");
    expect(await sharing.role("pending")).toBeUndefined();
    expect(await sharing.role("missing")).toBeUndefined();
    await expect(sharing.role("unavailable")).rejects.toThrow("The server answered 503.");
  });

  test("loads names for five restored lists within the server's request limit", async () => {
    const lists = ["one", "two", "three", "four", "five"];
    let active = 0;
    let peak = 0;
    const sharing = new Sharing(input.account.url, "token", async (url) => {
      const list = new URL(url).pathname.split("/").at(-2);
      const count = ++active;
      peak = Math.max(peak, count);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active -= 1;
      if (count > 3) return new Response(null, { status: 429 });
      return Response.json({
        items: [
          { id: `${list}-id`, name: `Member ${list}`, role: "viewer", joined: true, you: false },
        ],
        total: 1,
      });
    });

    const names = await sharing.restoredNames(lists, new AbortController().signal);
    expect([...names]).toEqual(lists.map((list) => [`${list}-id`, `Member ${list}`]));
    expect(peak).toBe(1);
  });

  test("skips missing restored lists and stops querying when the review closes", async () => {
    const controller = new AbortController();
    const requests: string[] = [];
    let cancelled = false;
    const sharing = new Sharing(input.account.url, "token", async (url, init) => {
      const list = new URL(url).pathname.split("/").at(-2) ?? "";
      requests.push(list);
      if (list === "missing") return new Response(null, { status: 404 });
      if (list === "cancel") {
        controller.abort();
        cancelled = init?.signal?.aborted === true;
      }
      return Response.json({
        items: [{ id: list, name: "Member", role: "viewer", joined: true, you: false }],
        total: 1,
      });
    });

    const names = await sharing.restoredNames(
      ["missing", "available", "cancel", "later"],
      controller.signal
    );
    expect([...names]).toEqual([["available", "Member"]]);
    expect(requests).toEqual(["missing", "available", "cancel"]);
    expect(cancelled).toBe(true);
  });

  test("finds a person and sends the invitation and key plan together", async () => {
    const id = crypto.randomUUID();
    const keys = { history: crypto.randomUUID(), position: 9 };
    const plan = { proof: "cHJvb2Y" };
    const member = { id, name: "sam", role: "editor", joined: false, you: false };
    const requests: { path: string; body: unknown }[] = [];
    const sharing = new Sharing(input.account.url, "token", async (url, init) => {
      const { pathname: path } = new URL(url);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      requests.push({ path, body: JSON.parse(String(init?.body)) });
      return path.endsWith("/people")
        ? Response.json({ id, name: "sam" })
        : Response.json({ member, keys }, { status: 201 });
    });

    const person = await sharing.find("list", "sam");
    expect(person).toEqual({ id, name: "sam" });
    const invitation = { id: person.id, account: person.name, role: "editor", keys: plan } as const;
    expect(await sharing.invite("list", invitation)).toEqual({ member, keys });
    expect(requests).toEqual([
      { path: "/api/v1/lists/list/people", body: { account: "sam" } },
      { path: "/api/v1/lists/list/members", body: invitation },
    ]);
  });

  test("reads as many pages of invitations as the screen shows", async () => {
    const all = Array.from({ length: 45 }, (_, index) => ({
      id: `invitation-${index}`,
      list: `list-${index}`,
      owner: "owner",
      ownerName: "Robin",
      role: "viewer",
    }));
    let offsets: number[] = [];
    let size = 20;
    const sharing = new Sharing(input.account.url, "token", async (url) => {
      const { pathname, searchParams } = new URL(url);
      expect(pathname).toBe("/api/v1/invitations");
      const offset = Number(searchParams.get("offset"));
      offsets.push(offset);
      return Response.json({ items: all.slice(offset, offset + size), total: all.length });
    });

    expect(await sharing.invitations()).toEqual({ items: all.slice(0, 20), more: true });
    expect(await sharing.invitations(21)).toEqual({ items: all.slice(0, 40), more: true });
    expect(offsets).toEqual([0, 0, 20]);
    offsets = [];
    expect(await sharing.invitations(100)).toEqual({ items: all, more: false });
    expect(offsets).toEqual([0, 20, 40]);
    // Somebody answered the rest between two pages.
    size = 0;
    expect(await sharing.invitations()).toEqual({ items: [], more: false });
  });

  test("a removal without keys posts an empty object and still preserves conflict codes", async () => {
    const requests: unknown[] = [];
    const sharing = new Sharing(input.account.url, "token", async (url, init) => {
      expect(new URL(url).pathname).toBe("/api/v1/lists/list/members/person/remove");
      expect(init?.method).toBe("POST");
      requests.push(JSON.parse(String(init?.body)));
      return requests.length === 1
        ? Response.json({})
        : Response.json({ error: "Conflict", code: "SHARING_CONFLICT" }, { status: 409 });
    });

    expect(await sharing.remove("list", "person")).toEqual({});
    const plan = { proof: "cHJvb2Y" };
    const error = await sharing.remove("list", "person", plan).catch((failure: unknown) => failure);
    expect(refused(error, "SHARING_CONFLICT")).toBe(true);
    expect(requests).toEqual([{}, { keys: plan }]);
  });
});
