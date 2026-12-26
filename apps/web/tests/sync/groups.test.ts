// What an account's sharing key accepts from the server after the account's key was replaced.

import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  createGroup,
  generateIdentity,
  newKeys,
  openSharing,
  saveSharing,
  type VaultHeader,
  type VaultKeys,
} from "@taskies/wasm/crypto";
import { loadTestCrypto } from "@test/domain";
import { FakeSharing } from "@test/sharing";
import { testVault } from "@test/vault";
import { Groups, SharingRoutes, type SharingSeen } from "@web/sync/groups";
import type { VaultInput } from "@web/sync/types";

beforeAll(loadTestCrypto);

const input = {
  account: { id: "a", kind: "taskies", url: "https://tasks.example.com" },
  secret: "token",
} as VaultInput;

/** An account with a sharing key under its first data key. */
async function account() {
  const server = new FakeSharing();
  const vault = testVault();
  const header: VaultHeader = { ...vault.header };
  const routes = new SharingRoutes(async (url, init) => {
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    const target = new URL(url);
    if (target.pathname === "/api/auth/me") return Response.json({ data: { id: server.user } });
    return server.answer(target, init?.method ?? "GET", body, header);
  });
  const load = (key: VaultKeys, seen?: SharingSeen) =>
    Groups.load(routes, input, key, "only_my_devices", seen);
  const groups = await load(vault.keys);
  /** Replaces both keys, as the server stores them in one step. */
  const replace = async () => {
    const { keys } = newKeys("a passphrase for the new key").replacement;
    const carried = await groups.carry();
    const update = saveSharing(carried.identity, keys, carried.trust, carried.revision);
    header.kid = keys.kid;
    server.save(update, header);
    return keys;
  };
  return { server, old: vault.keys, groups, load, replace };
}

describe("a replaced key", () => {
  test("keeps the groups of the account", async () => {
    const { groups, load, replace } = await account();
    const id = await groups.create();
    const next = await load(await replace());
    const { header } = await next.open(id);
    expect(header.members.map((member) => member.account)).toEqual([next.user]);
    // The group moves to the new sharing key.
    expect(await next.settle(id, [])).toBe(true);
    expect(await next.settle(id, [])).toBe(false);
  });

  test("a sharing key under the old one is refused", async () => {
    const { server, old, load, replace } = await account();
    const held = server.state;
    const next = await replace();
    const { state } = server;
    server.state = held;
    await expect(load(next)).rejects.toThrow("under another key");
    // Its sealed parts do not open under the new key's name either.
    if (!held || !state) throw new Error("no sharing key");
    const forged = saveSharing(generateIdentity(server.user), old, {}, state.revision);
    server.state = { ...forged, kid: next.kid };
    await expect(load(next)).rejects.toThrow("do not match");
    server.state = state;
    expect((await load(next)).seen).toEqual({ kid: next.kid, revision: state.revision });
  });

  test("a revision below the last one is refused", async () => {
    const { server, old, groups, load } = await account();
    const first = server.state;
    await groups.create();
    server.state = first;
    await expect(load(old, groups.seen)).rejects.toThrow("do not match");
  });

  test("a group signed by the old sharing key is refused", async () => {
    const { server, old, load, replace } = await account();
    if (!server.state) throw new Error("no sharing key");

    const stolen = openSharing(server.state, old, server.user, 0, "only_my_devices");
    const next = await load(await replace());
    const { group, change } = createGroup(stolen.identity, old, stolen.trust, "only_my_devices");
    server.keep(change as Parameters<FakeSharing["keep"]>[0]);
    await expect(next.open(group.header.group)).rejects.toThrow("do not match");
  });
});
