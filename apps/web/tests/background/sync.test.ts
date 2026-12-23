import { expect, test } from "@rstest/core";
import { answerWorker, backgroundSync } from "@web/background/sync";

const ask = () => (globalThis as unknown as { taskiesSync: () => string }).taskiesSync();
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
