import { describe, expect, test } from "@rstest/core";
import { SharingRoutes } from "@web/sync/groups";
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
      expect(url).toBe("https://tasks.example.com/api/auth/sharing/changes");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual(body);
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
