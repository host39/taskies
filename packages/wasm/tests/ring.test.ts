import { readFile } from "node:fs/promises";
import { beforeAll, expect, test } from "@rstest/core";
import { createVault, deviceKey, ListKeys, loadCrypto } from "#ts/crypto";

beforeAll(async () => {
  const wasm = new URL("../pkg/taskies_crypto_wasm_bg.wasm", import.meta.url);
  await loadCrypto({ module_or_path: await readFile(wasm) });
});

const account = "01890a5d-ac96-774b-bcce-b302099a8057";
const history = "01890a5d-ac96-774b-bcce-b302099a8058";
const group = "01890a5d-ac96-774b-bcce-b302099a8059";

test("the sealed ring keeps a committed list available between rounds", () => {
  const pair = deviceKey();
  const { keys, vault } = createVault(account, pair.publicKey, 1);
  pair.free();
  const sharing = { ...vault.sharing, revision: 1 };
  const page = {
    history,
    kid: keys.kid,
    position: 0,
    revision: 1,
    more: false,
    groups: [],
    gone: [],
  };
  const lists = ListKeys.open(keys, account, "server", sharing, 0);
  expect(lists.begin()).toBe("since=0");
  expect(lists.add(page)).toBeUndefined();
  expect(lists.apply()).toEqual([]);
  expect(lists.retry([])).toEqual([]);
  const empty = lists.seal();
  const plan = lists.plan([{ kind: "create", group }]);
  expect(plan && "request" in plan).toBe(true);
  expect(lists.writing(group)).toBeUndefined();
  lists.done({ history, position: 1 });
  expect(lists.group(group)).toEqual({
    id: group,
    private: true,
    manages: true,
    accepted: true,
    people: [],
  });
  const writing = lists.writing(group);
  if (!writing) throw new Error("Missing list key");
  lists.beforeRecords();
  lists.afterRecords([group]);
  const stored = lists.seal();
  expect(stored).not.toBe(empty);
  expect(lists.seal()).toBe(stored);
  lists.free();

  const reopened = ListKeys.open(keys, account, "server", sharing, 1, stored);
  expect(reopened.admit(group, writing.kid).kid).toBe(writing.kid);
  expect(reopened.seal()).toBe(stored);
  expect(reopened.begin()).toBe("since=1");
  expect(() => reopened.add(page)).toThrow(expect.objectContaining({ name: "Restored" }));
  reopened.free();

  expect(() => ListKeys.open(keys, account, "server", sharing, 1, "damaged")).toThrow(
    expect.objectContaining({ name: "Damaged" })
  );
  const fresh = ListKeys.open(keys, account, "server", sharing, 1);
  expect(fresh.group(group)).toBeUndefined();
  expect(fresh.begin()).toBe("since=0");
  fresh.free();
});
