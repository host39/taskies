// The first-reminder ask (#109): notifications once, then Android's "Alarms and reminders".

import { describe, expect, test } from "@rstest/core";
import { type AskDeps, ask, missing } from "@web/reminders/access";
import type { Access } from "@web/reminders/mobile";
import type { Memory, Notifier } from "@web/reminders/reminders";

function memory(): Memory {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
  };
}

/** A notifier that answers the dialog with `answer` and counts how often it was shown. */
function notifier(start: NotificationPermission, answer: NotificationPermission) {
  let state = start;
  const counts = { requests: 0 };
  const value: Notifier = {
    permission: async () => state,
    request: async () => {
      counts.requests += 1;
      state = answer;
      return state;
    },
    show: async () => undefined,
    listen: () => () => undefined,
  };
  return { value, counts };
}

function deps(
  start: NotificationPermission,
  answer: NotificationPermission,
  alarms: Access | null,
  store: Memory = memory()
) {
  const opened: string[] = [];
  const { value, counts } = notifier(start, answer);
  const result: AskDeps = {
    notifier: value,
    access: async () => alarms,
    open: async (kind) => {
      opened.push(kind);
    },
    memory: store,
  };
  return { deps: result, opened, counts };
}

describe("first reminder ask", () => {
  test("asks for notifications, then opens Alarms and reminders once", async () => {
    const store = memory();
    const first = deps("default", "granted", { exact: false, fullScreen: true }, store);
    expect(await ask(first.deps)).toBe("granted");
    expect(first.counts.requests).toBe(1);
    expect(first.opened).toEqual(["exact"]);

    const again = deps("granted", "granted", { exact: false, fullScreen: true }, store);
    await ask(again.deps);
    expect(again.counts.requests).toBe(0);
    expect(again.opened).toEqual([]);
  });

  test("opens Alarms and reminders once if notifications were already allowed", async () => {
    const allowed = deps("granted", "granted", { exact: false, fullScreen: true });
    expect(await ask(allowed.deps)).toBe("granted");
    expect(await ask(allowed.deps)).toBe("granted");
    expect(allowed.counts.requests).toBe(0);
    expect(allowed.opened).toEqual(["exact"]);
  });

  test("does not send a person who refused notifications to the alarm setting", async () => {
    const refused = deps("default", "denied", { exact: false, fullScreen: true });
    expect(await ask(refused.deps)).toBe("denied");
    expect(refused.opened).toEqual([]);
  });

  test("does not show the dialog again after a refusal", async () => {
    const blocked = deps("denied", "denied", null);
    expect(await ask(blocked.deps)).toBe("denied");
    expect(blocked.counts.requests).toBe(0);
  });

  test("leaves the setting closed when exact alarms are on (and off Android)", async () => {
    const on = deps("default", "granted", { exact: true, fullScreen: true });
    await ask(on.deps);
    expect(on.opened).toEqual([]);
    const other = deps("default", "granted", null);
    await ask(other.deps);
    expect(other.opened).toEqual([]);
  });
});

describe("what keeps reminders from ringing", () => {
  const off: Access = { exact: false, fullScreen: false };

  test("names notifications first, and nothing else while they are off", () => {
    expect(missing("default", off, "nonstop")).toEqual(["notifications"]);
    expect(missing("denied", off, "nonstop")).toEqual(["blocked"]);
  });

  test("names Android alarm access, the lock screen only for ringing modes", () => {
    expect(missing("granted", off, "once")).toEqual(["exact"]);
    expect(missing("granted", off, "fiveTimes")).toEqual(["exact", "fullScreen"]);
    expect(missing("granted", off, undefined)).toEqual(["exact"]);
    expect(missing("granted", { exact: true, fullScreen: true }, "nonstop")).toEqual([]);
    expect(missing("granted", null, "nonstop")).toEqual([]);
    expect(missing(null, null, "once")).toEqual([]);
  });
});
