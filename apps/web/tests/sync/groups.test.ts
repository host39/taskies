import { beforeAll, describe, expect, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import {
  type Access,
  createVault,
  newKeys,
  sealPart,
  type VaultHeader,
} from "@taskies/wasm/crypto";
import { loadTestCrypto } from "@test/domain";
import { FakeSharing } from "@test/sharing";
import { serverPublicKey, testVault } from "@test/vault";
import { Groups, SharingRoutes, type SharingSeen } from "@web/sync/groups";
import { readState, TaskiesAdapter } from "@web/sync/taskies";
import type { VaultInput } from "@web/sync/types";
import { VaultFailure } from "@web/sync/vault";

beforeAll(loadTestCrypto);

const input = {
  account: { id: "a", kind: "taskies", url: "https://tasks.example.com" },
  secret: "token",
} as VaultInput;
const PAGE = "/api/auth/sharing/groups";
const CHANGES = apiRoutes.listKeys;
const CLEANUP = apiRoutes.cleanListKeys;

async function createGroup(groups: Groups, list: string = crypto.randomUUID()): Promise<string> {
  const group = (await groups.ensureOwnedLists([list])).get(list);
  if (!group) throw new Error("Missing test list group");
  return group;
}

async function account(user?: string, beforeChanges?: () => Promise<void>) {
  const server = new FakeSharing(user);
  const { vault, keys } = createVault(server.user, serverPublicKey(), 1);
  const { sharing, serverKey: _, ...initial } = vault;
  let header: VaultHeader = { ...initial, epoch: 1 };
  expect(server.save(sharing, header)).toBeUndefined();

  const requests: string[] = [];
  const pages: { since: string | null; groups: number }[] = [];
  let conflict = false;
  let pageFailure: number | undefined;
  let rejectSave = false;
  const routes = new SharingRoutes(async (url, init) => {
    const target = new URL(url);
    const method = init?.method ?? "GET";
    requests.push(`${method} ${target.pathname}`);
    if (target.pathname === "/api/auth/me") return Response.json({ data: { id: server.user } });
    if (target.pathname === PAGE && pageFailure !== undefined) {
      return Response.json({ error: "Group read refused." }, { status: pageFailure });
    }
    if (method === "PUT" && rejectSave) {
      rejectSave = false;
      return Response.json({ error: "Could not save." }, { status: 503 });
    }
    if ((target.pathname === CHANGES || target.pathname === CLEANUP) && conflict) {
      conflict = false;
      return Response.json({ error: "Conflict", code: "SHARING_CONFLICT" }, { status: 409 });
    }
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "POST" && target.pathname === CHANGES) await beforeChanges?.();
    const response = server.answer(target, method, body, header);
    if (method === "GET" && target.pathname === PAGE && response.ok) {
      const { data } = await response.clone().json();
      pages.push({ since: target.searchParams.get("since"), groups: data.groups.length });
    }
    return response;
  });

  const load = (key = keys, access: Access = "server", seen?: SharingSeen, ring?: string) =>
    Groups.load(routes, input, key, access, seen, ring);
  const groups = await load();
  const replace = async (source = groups) => {
    const { replacement } = newKeys("a passphrase for the new key");
    const { rotation, header: next } = await source.rotation(header, replacement, null, true);
    if (!rotation.sharing) throw new Error("Missing sharing key update");
    expect(server.save(rotation.sharing, next, rotation.own)).toBeUndefined();
    header = next;
    return replacement.keys;
  };
  return {
    server,
    keys,
    groups,
    load,
    replace,
    requests,
    pages,
    failGroupReads: (status: number) => {
      pageFailure = status;
    },
    rejectNextSave: () => {
      rejectSave = true;
    },
    conflictOnce: () => {
      conflict = true;
    },
  };
}

function addPerson(server: FakeSharing, id: string = crypto.randomUUID()) {
  const { vault } = createVault(id, serverPublicKey(), 1);
  if (server.people.has(id)) server.updatePerson(id, vault.sharing.publicKey);
  else server.people.set(id, { publicKey: vault.sharing.publicKey, open: false });
  return id;
}

async function verify(groups: Groups, id: string): Promise<void> {
  const person = await groups.person(id);
  if (!person) throw new Error("Missing test person's key");
  await groups.accept(person, true);
}

function listRequests(requests: string[]): string[] {
  return requests.filter(
    (request) => request.includes(PAGE) || request.includes(CHANGES) || request.includes(CLEANUP)
  );
}

describe("the shared-list ring", () => {
  test("two devices racing to save a list use the same private key", async () => {
    let release = () => {};
    const bothWriting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writing = 0;
    const { groups, load, requests } = await account(undefined, () => {
      if (++writing === 2) release();
      return bothWriting;
    });
    const peer = await load();
    const [first, second] = await Promise.all([
      createGroup(groups, "home"),
      createGroup(peer, "home"),
    ]);
    expect(second).toBe(first);
    expect(groups.writing(first).kid).toBe(peer.writing(first).kid);
    expect(requests.filter((request) => request === `POST ${CHANGES}`)).toHaveLength(2);
  });

  test("accepting the owner immediately opens only their invitation", async () => {
    const { groups, server } = await account();
    const member = crypto.randomUUID();
    const vault = testVault(1, member);
    server.people.set(member, { publicKey: vault.sharing.publicKey, open: false });
    const list = crypto.randomUUID();
    const group = await createGroup(groups, list);
    await groups.admit(group, member);
    const shared = sealPart(groups.writing(group), "shared", "projects", list, {
      id: list,
      name: "Groceries",
    });
    const invitation = { owner: server.user, list, project: { list, group, shared } };

    const peer = server.member(member, vault.sharing, vault.header);
    const routes = new SharingRoutes(async (url, init) => {
      const target = new URL(url);
      if (target.pathname === "/api/auth/me") return Response.json({ data: { id: member } });
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      return peer.answer(target, init?.method ?? "GET", body, vault.header);
    });
    const reader = await Groups.load(routes, input, vault.keys, "end_to_end");
    await reader.read();
    await expect(reader.invited(invitation)).rejects.toMatchObject({ person: server.user });

    expect((await reader.person(server.user))?.familiarity).toBe("new");
    expect(await reader.openInvitation(invitation)).toBe("Groceries");
    expect((await reader.person(server.user))?.familiarity).toBe("accepted");
    await verify(reader, server.user);
    expect((await reader.person(server.user))?.familiarity).toBe("verified");
    await expect(reader.invited({ ...invitation, owner: member })).rejects.toThrow(
      "cannot be read"
    );
    expect(await reader.invited(invitation)).toBe("Groceries");
    await reader.stopOnChange(true);
    addPerson(peer, server.user);
    await reader.read();
    expect(() => reader.writing(group)).toThrow();

    await verify(reader, server.user);
    expect((await reader.person(server.user))?.familiarity).toBe("verified");
    expect(() => reader.writing(group)).toThrow();
    expect(await reader.invited(invitation)).toBe("Groceries");
  });

  test("a stored ring needs one small request", async () => {
    const { groups, load, keys, server, pages, requests } = await account();
    const id = await createGroup(groups);
    await groups.read();
    const reopened = await load(keys, "server", groups.seen, groups.seal());
    requests.length = 0;
    pages.length = 0;

    await reopened.read();
    expect(pages).toEqual([{ since: String(server.position), groups: 0 }]);
    expect(requests).toEqual([`GET ${PAGE}`]);
    expect(reopened.writing(id).kid).toBe(groups.writing(id).kid);
  });

  test("a ring without a connection opens a list", async () => {
    const { groups, keys } = await account();
    const id = await createGroup(groups);
    const kid = groups.writing(id).kid;
    const state = structuredClone({ vault: keys.kid, sharing: groups.seen, ring: groups.seal() });
    groups.free();

    const requests: string[] = [];
    const adapter = new TaskiesAdapter(async (url, init) => {
      requests.push(`${init?.method} ${new URL(url).pathname}`);
      throw new TypeError("network");
    });
    const reopened = await adapter.groups(
      { ...input, account: { ...input.account, state } },
      keys,
      "server",
      true
    );
    expect(reopened.groupKey(id, kid).kid).toBe(kid);
    expect(() => reopened.writing(id)).toThrow("cannot be reached");
    await expect(reopened.ensureOwnedLists(["new-list"])).rejects.toMatchObject({
      status: "offline",
    });
    await expect(reopened.join(id)).rejects.toMatchObject({ status: "offline" });
    await expect(reopened.rejoin(id)).rejects.toMatchObject({ status: "offline" });
    expect(requests).toEqual(["GET /api/auth/me"]);
    await expect(
      adapter.groups({ ...input, account: { ...input.account, state } }, keys, "server")
    ).rejects.toMatchObject({ status: "offline" });
    const second = await adapter.groups(
      { ...input, account: { ...input.account, state } },
      keys,
      "server",
      true
    );
    expect(second).toBe(reopened);
    adapter.forget(input.account.id);
    expect(() => reopened.groupKey(id, kid)).toThrow();
  });

  test("an offline ring requires the same account, key and authenticated cache", async () => {
    const { groups, keys } = await account();
    await createGroup(groups);
    const sharing = groups.seen;
    const ring = groups.seal();
    groups.free();
    const adapter = new TaskiesAdapter(async () => {
      throw new TypeError("network");
    });
    const state = { vault: keys.kid, sharing, ring };
    const open = (stored: unknown, id = input.account.id, key = keys) =>
      adapter.groups(
        { ...input, account: { ...input.account, state: stored, id } },
        key,
        "server",
        true
      );
    const wrong = createVault(crypto.randomUUID(), serverPublicKey(), 1).keys;
    await expect(open(state, "another")).rejects.toMatchObject({ status: "offline" });
    await expect(open(state, input.account.id, wrong)).rejects.toMatchObject({ status: "offline" });
    await expect(open({ ...state, ring: "unreadable" })).rejects.toMatchObject({
      status: "offline",
    });
    const snapshot = sharing.snapshot;
    if (!snapshot) throw new Error("Missing sharing cache");
    expect(snapshot.sharing).not.toHaveProperty("proof");
    const damaged = { ...snapshot, sharing: { ...snapshot.sharing, trust: "unreadable" } };
    await expect(
      open({ ...state, sharing: { ...sharing, snapshot: damaged } })
    ).rejects.toMatchObject({ status: "offline" });
    expect(readState({ ...state, sharing: { ...sharing, snapshot: {} } }).sharing).toMatchObject({
      kid: sharing.kid,
      revision: sharing.revision,
    });
  });

  test("an unreadable key ring stops sharing instead of dropping saved record checkpoints", async () => {
    const { groups, keys, load } = await account();
    await createGroup(groups);
    await expect(load(keys, "server", groups.seen, "unreadable")).rejects.toMatchObject({
      name: "Damaged",
    });
  });

  test("a change is one request", async () => {
    const { groups, server, requests } = await account();
    const peer = addPerson(server);
    const first = await createGroup(groups);
    const second = await createGroup(groups);
    await groups.admit(first, peer);
    await groups.admit(second, peer);
    groups.beforeRecords([first, second]);
    const before = server.position;
    requests.length = 0;

    await expect(
      groups.settle(
        new Map([
          [first, new Set()],
          [second, new Set()],
        ])
      )
    ).resolves.toBe(true);
    expect(listRequests(requests)).toEqual([`GET ${PAGE}`, `POST ${CLEANUP}`]);
    expect(server.position).toBe(before + 1);
    expect(groups.group(first)?.people.map(({ account }) => account)).toEqual([groups.user]);
    expect(groups.group(second)?.people.map(({ account }) => account)).toEqual([groups.user]);
  });

  test.each([false, true])(
    "cleanup keeps a later invitation even after refreshing before settle (%s)",
    async (refresh) => {
      const { groups, load, server, conflictOnce } = await account();
      const id = await createGroup(groups);
      const departed = addPerson(server);
      const invited = addPerson(server);
      await groups.admit(id, departed);
      const other = await load();

      groups.beforeRecords([id]);
      // Taskies saw the departure before the other owner device invited someone else.
      const members = new Map([[id, new Set<string>()]]);
      await other.admit(id, invited);
      if (refresh) await groups.read();
      conflictOnce();
      await groups.settle(members);

      await other.read();
      const people = other.group(id)?.people.map(({ account }) => account);
      expect(people).not.toContain(departed);
      expect(people).toContain(invited);
    }
  );

  test("a conflict is read and planned again", async () => {
    const { groups, requests, server, conflictOnce } = await account();
    requests.length = 0;
    conflictOnce();
    const id = await createGroup(groups);
    expect(listRequests(requests)).toEqual([
      `GET ${PAGE}`,
      `POST ${CHANGES}`,
      `GET ${PAGE}`,
      `POST ${CHANGES}`,
    ]);
    expect(server.position).toBe(1);
    expect(groups.group(id)).toMatchObject({ private: true, manages: true });
  });

  test("the first invitation needs no comparison and replans after a conflict", async () => {
    const { load, replace, requests, server } = await account();
    const owner = await load(await replace(), "end_to_end");
    const group = await createGroup(owner);
    const peer = addPerson(server);
    const sent: unknown[] = [];
    const send = async (keys?: unknown) => {
      sent.push(keys);
      if (sent.length === 1) throw new VaultFailure("Conflict", "error", "SHARING_CONFLICT");
      const result = server.answer(new URL(CHANGES, input.account.url), "POST", { keys });
      expect(result.ok).toBe(true);
      return (await result.json()).data;
    };
    requests.length = 0;

    expect((await owner.person(peer))?.familiarity).toBe("new");
    await expect(
      owner.give(group, peer, async () => ({ history: server.history, position: 1 }))
    ).rejects.toThrow("did not confirm");
    expect((await owner.person(peer))?.familiarity).toBe("new");
    expect(sent).toEqual([]);
    expect(owner.group(group)?.private).toBe(true);
    await owner.give(group, peer, send);
    expect((await owner.person(peer))?.familiarity).toBe("accepted");
    await verify(owner, peer);
    expect((await owner.person(peer))?.familiarity).toBe("verified");
    expect(sent).toHaveLength(2);
    expect(owner.group(group)?.people.map(({ account }) => account)).toContain(peer);
    expect(requests).not.toContain(`POST ${CHANGES}`);
  });

  test("a former member is invited without keys only when RSAuth asks for consent", async () => {
    const { groups, server } = await account();
    const group = await createGroup(groups);
    const peer = addPerson(server);
    const sent: unknown[] = [];

    await expect(
      groups.give(group, peer, async (keys) => {
        sent.push(keys);
        if (keys !== undefined) throw new VaultFailure("Left", "error", "LEFT_GROUP");
        return undefined;
      })
    ).rejects.toThrow("They have to choose Allow");
    expect(sent).toEqual([expect.any(Object), undefined]);
    expect(groups.group(group)?.private).toBe(true);
  });

  test("a removal with no available group key still sends once", async () => {
    const { groups, requests, server } = await account();
    const missing = crypto.randomUUID();
    const peer = addPerson(server);
    const sent: unknown[] = [];

    await groups.take(missing, peer, async (keys) => {
      sent.push(keys);
      return undefined;
    });

    expect(sent).toEqual([undefined]);
    expect(requests).not.toContain(`POST ${CHANGES}`);
  });

  test("a removal can proceed when a fresh group read is temporarily unavailable", async () => {
    const { groups, failGroupReads } = await account();
    const group = await createGroup(groups);
    const peer = crypto.randomUUID();
    const sent: unknown[] = [];
    const send = async (keys?: unknown) => {
      sent.push(keys);
      return undefined;
    };

    failGroupReads(503);
    await groups.take(group, peer, send);
    expect(sent).toEqual([undefined]);

    failGroupReads(403);
    await expect(groups.take(group, peer, send)).rejects.toThrow("Group read refused.");
    expect(sent).toEqual([undefined]);
  });

  test("a failed atomic removal does not send a second request without keys", async () => {
    const { groups, server } = await account();
    const group = await createGroup(groups);
    const peer = addPerson(server);
    await groups.admit(group, peer);
    const sent: unknown[] = [];

    await expect(
      groups.take(group, peer, async (keys) => {
        sent.push(keys);
        throw new VaultFailure("Unavailable", "error", undefined, undefined, 503);
      })
    ).rejects.toThrow("Unavailable");
    expect(sent).toEqual([expect.any(Object)]);
  });

  test("a changed key renews the list and keeps an unverified notice across devices", async () => {
    const { load, replace, server, rejectNextSave } = await account();
    const key = await replace();
    const owner = await load(key, "end_to_end");
    const group = await createGroup(owner);
    const peer = addPerson(server);
    await owner.admit(group, peer);
    await verify(owner, peer);
    const old = owner.writing(group).kid;
    addPerson(server, peer);
    rejectNextSave();
    await expect(owner.read()).rejects.toThrow();
    expect(owner.status.notices).toHaveLength(1);
    await owner.read();
    const changed = await owner.person(peer);
    expect(changed?.familiarity).toBe("accepted");
    expect(owner.status).toEqual({
      stopsOnChange: false,
      notices: [{ account: peer, code: changed?.code, change: "not_confirmed", held: false }],
    });
    expect(await owner.settle(new Map())).toBe(true);
    expect(owner.writing(group).kid).not.toBe(old);
    expect(await owner.lacking(group, [peer])).toEqual([]);
    const second = await load(key, "end_to_end");
    expect(second.status).toEqual(owner.status);
    const notice = second.status.notices[0];
    addPerson(server, peer);
    await second.dismissNotice(notice);
    expect(second.status.notices[0].code).not.toBe(notice.code);
    await second.dismissNotice(second.status.notices[0]);
    await owner.read();
    expect(owner.status.notices).toEqual([]);
    expect((await owner.person(peer))?.familiarity).toBe("accepted");
  }, 20_000);

  test("a strict account holds writes on every device until the current code matches", async () => {
    const { load, replace, server, rejectNextSave } = await account();
    const key = await replace();
    const owner = await load(key, "end_to_end");
    const second = await load(key, "end_to_end");
    const group = await createGroup(owner);
    const peer = addPerson(server);
    rejectNextSave();
    await expect(owner.stopOnChange(true)).rejects.toThrow();
    expect(owner.status.stopsOnChange).toBe(false);
    await owner.stopOnChange(true);
    await owner.admit(group, peer);
    await second.read();
    expect(second.status.stopsOnChange).toBe(true);
    const before = await second.person(peer);
    if (!before) throw new Error("Missing test key");
    addPerson(server, peer);
    await owner.read();
    await second.read();
    const [notice] = owner.status.notices;
    expect(notice).toMatchObject({ account: peer, held: true });
    expect(() => owner.writing(group)).toThrow();
    expect(() => second.writing(group)).toThrow();
    await expect(second.dismissNotice(notice)).rejects.toThrow("Compare");
    await expect(second.accept(before, true)).rejects.toThrow("code changed");
    rejectNextSave();
    await expect(verify(second, peer)).rejects.toThrow();
    expect(() => second.writing(group)).toThrow();
    await verify(second, peer);
    await owner.read();
    expect(owner.status.notices).toEqual([]);
    expect((await owner.person(peer))?.familiarity).toBe("verified");
    await owner.settle(new Map());
    expect(owner.writing(group).kid).toBeTruthy();
    addPerson(server, peer);
    await owner.read();
    expect(() => owner.writing(group)).toThrow();
    await owner.stopOnChange(false);
    expect(owner.status.notices[0].held).toBe(false);
    expect((await owner.person(peer))?.familiarity).toBe("accepted");
  }, 20_000);

  test("a changed key stops an invitation but not a removal in strict mode", async () => {
    const { load, replace, server } = await account();
    const owner = await load(await replace(), "end_to_end");
    await owner.stopOnChange(true);
    const first = addPerson(server);
    const second = addPerson(server);
    await verify(owner, first);
    await verify(owner, second);
    const id = await createGroup(owner);
    await owner.admit(id, first);
    await owner.admit(id, second);
    const other = await createGroup(owner);

    addPerson(server, second);
    expect(await owner.person(second)).toMatchObject({ familiarity: "changed" });
    await expect(owner.admit(other, second)).rejects.toMatchObject({ person: second });
    expect(owner.group(other)?.private).toBe(true);
    expect(owner.group(id)?.people.map(({ account }) => account)).toContain(first);
    expect(owner.group(id)).toMatchObject({ manages: true, private: false });
    expect(owner.available(id)).toBe(true);
    owner.beforeRecords([id]);
    await expect(owner.settle(new Map([[id, new Set([second])]]))).resolves.toBe(true);
    expect(owner.group(id)?.people.map(({ account }) => account)).toEqual([owner.user]);
  }, 20_000);

  test("a contact's signed end-to-end key change survives the sharing response", async () => {
    const owner = await account();
    const contact = await account(crypto.randomUUID());
    const id = contact.server.user;
    const initial = contact.server.state?.publicKey;
    if (!initial) throw new Error("Missing test contact's key");
    owner.server.people.set(id, { publicKey: initial, open: true });
    const groups = await owner.load(await owner.replace(), "end_to_end");
    await verify(groups, id);
    const group = await createGroup(groups);
    await groups.admit(group, id);
    await contact.replace();
    const rotated = contact.server.state?.publicKey;
    if (!rotated) throw new Error("Missing rotated test key");
    expect(rotated.vouch).toEqual(expect.any(String));
    owner.server.updatePerson(id, rotated);

    expect(await groups.person(id)).toMatchObject({ key: rotated, familiarity: "changed" });
    await groups.read();
    expect(groups.status.notices[0]).toMatchObject({ account: id, change: "end_to_end" });
    await groups.settle(new Map());
    await groups.dismissNotice(groups.status.notices[0]);
    owner.server.updatePerson(id, rotated, true);
    await groups.read();
    expect(groups.status.notices[0]).toMatchObject({ account: id, change: "server_can_open" });
  });

  test("an account key that another device replaced is noticed", async () => {
    const { groups, load, replace, server } = await account();
    const id = await createGroup(groups);
    const listKey = groups.writing(id).kid;
    const priorSharing = server.state;
    const next = await replace();
    await expect(groups.read()).rejects.toMatchObject({ name: "OtherKey" });

    const currentSharing = server.state;
    server.state = priorSharing;
    await expect(load(next, "end_to_end")).rejects.toMatchObject({ name: "OtherKey" });

    server.state = currentSharing;
    const reopened = await load(next, "end_to_end");
    await reopened.read();
    expect(reopened.group(id)).toMatchObject({ private: true, manages: true });
    expect(reopened.groupKey(id, listKey).kid).toBe(listKey);
    expect(() => reopened.writing(id)).toThrow();
    await reopened.settle(new Map());
    expect(reopened.writing(id).kid).not.toBe(listKey);
  }, 20_000);

  test("a sharing revision below the last one is refused", async () => {
    const { server, replace, load } = await account();
    const key = await replace();
    const owner = await load(key, "end_to_end");
    const first = server.state;
    await verify(owner, addPerson(server));
    expect(owner.seen.revision).toBeGreaterThan(first?.revision ?? 0);

    server.state = first;
    await expect(load(key, "end_to_end", owner.seen)).rejects.toMatchObject({
      name: "Rollback",
    });
  }, 20_000);

  test("old keys remain available after the ring reads the new key", async () => {
    const { server, groups } = await account();
    const id = await createGroup(groups);
    const peer = addPerson(server);
    await groups.admit(id, peer);
    const older = groups.writing(id).kid;
    groups.beforeRecords([id]);
    groups.afterRecords([id]);

    await groups.settle(new Map([[id, new Set()]]));
    const current = groups.writing(id).kid;
    expect(current).not.toBe(older);
    expect(groups.admitRecord(id, older).kid).toBe(older);
    groups.beforeRecords([id]);
    groups.afterRecords([id]);
    expect(() => groups.admitRecord(id, older)).toThrow();
    expect(groups.groupKey(id, older).kid).toBe(older);
  });
});
