import { expect, test } from "@rstest/core";
import { answerWorker, backgroundSync } from "@web/background/sync";

const ask = (remindersOnly = false) =>
  (globalThis as unknown as { taskiesSync: (remindersOnly: boolean) => string }).taskiesSync(
    remindersOnly
  );
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("starts one sync per request and tells how it ended once", async () => {
  let runs = 0;
  let finish: (() => void) | undefined;
  answerWorker(() => {
    runs += 1;
    return new Promise((resolve, reject) => {
      finish = runs === 1 ? resolve : () => reject(new Error("No store."));
    });
  });
  expect([ask(), ask(), runs]).toEqual(["running", "running", 1]);
  finish?.();
  await settle();
  expect(ask()).toBe("done");
  expect([ask(), runs]).toEqual(["running", 2]);
  finish?.();
  await settle();
  expect(ask()).toBe("failed");
});

test("keeps reminder-only refreshes distinct from account sync", async () => {
  const modes: boolean[] = [];
  let finish: (() => void) | undefined;
  answerWorker((remindersOnly) => {
    modes.push(remindersOnly);
    return new Promise((resolve) => {
      finish = resolve;
    });
  });

  expect(ask(true)).toBe("running");
  expect(ask()).toBe("running");
  expect(modes).toEqual([true]);
  finish?.();
  await settle();
  expect(ask(true)).toBe("done");

  expect(ask()).toBe("running");
  expect(modes).toEqual([true, false]);
  finish?.();
  await settle();
  expect(ask()).toBe("done");
});

test("sends what waited on widgets and alarms, then shows what came in", async () => {
  const steps: string[] = [];
  const step = (name: string) => async () => {
    steps.push(name);
  };
  await backgroundSync(
    {
      sync: {
        runAll: step("sync"),
        idle: async (id) => {
          steps.push(`idle ${id}`);
        },
        getState: () => ({ accounts: [{ id: "a" }] as never, status: {} }),
      },
      widgets: { drain: step("ticks"), publish: step("widgets") },
      schedule: { drain: step("actions"), schedule: step("reminders") },
    },
    step("stored")
  );
  expect(steps).toEqual(["ticks", "actions", "stored", "sync", "idle a", "widgets", "reminders"]);
});
