import { beforeAll, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { androidSummary, DailySummaries } from "@web/reminders/daily";
import { MemoryStore } from "@web/store/memory";
import { DAILY_SUMMARY } from "@web/store/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

async function fixture() {
  let now = new Date(2026, 11, 10, 8, 59).getTime();
  let nextId = 0;
  let allowed = true;
  const store = new MemoryStore();
  const clock = () => now;
  const workspace = await Workspace.open(store, clock, () => `task-${++nextId}`);
  const notices: string[] = [];
  const send = async (body: string) => {
    if (allowed) notices.push(body);
    return allowed;
  };
  const makeSummary = () => new DailySummaries(workspace, store, send, clock);
  const summary = makeSummary();

  return {
    workspace,
    store,
    notices,
    makeSummary,
    allow: (next: boolean) => {
      allowed = next;
    },
    check: async (day: number, hour: number, minute = 0) => {
      now = new Date(2026, 11, day, hour, minute).getTime();
      await summary.check();
    },
  };
}

test("today's and overdue tasks notify once after the chosen time and after reopening", async () => {
  const { workspace, store, notices, check, makeSummary } = await fixture();
  await workspace.setDailySummaryTime("09:00:00");
  await workspace.addTask({ title: "Send the draft", due: { date: "2026-12-10", time: null } });
  await workspace.addTask({ title: "Water the plants", due: { date: "2026-12-09", time: null } });
  const done = await workspace.addTask({
    title: "Archive notes",
    due: { date: "2026-12-10", time: null },
  });
  await workspace.toggleTask(done.id);
  await workspace.addTask({ title: "Tomorrow", due: { date: "2026-12-11", time: null } });
  const original = workspace.getState().tasks;

  await check(10, 8, 59);
  expect(notices).toEqual([]);
  await check(10, 9);
  await check(10, 9, 10);
  await makeSummary().check();

  expect(notices).toEqual(["Today: Send the draft\nOverdue: Water the plants"]);
  expect((await store.loadDevice()).meta).toContainEqual({
    id: DAILY_SUMMARY,
    seq: 1,
    summaryDay: "2026-12-10",
  });
  expect((await store.load()).tasks).toEqual(original);
});

test("quiet hours can defer yesterday's summary, reclassifying tasks on delivery day", async () => {
  const { workspace, notices, check } = await fixture();
  await workspace.setDailySummaryTime("23:00:00");
  await workspace.setQuietHours({ start: "22:00:00", end: "07:00:00" });
  await workspace.addTask({ title: "Workshop", due: { date: "2026-12-11", time: null } });
  await workspace.addTask({ title: "Prepare materials", due: { date: "2026-12-10", time: null } });
  await check(10, 23);
  await check(11, 6, 59);
  expect(notices).toEqual([]);
  await check(11, 7);
  expect(notices).toEqual(["Today: Workshop\nOverdue: Prepare materials"]);

  // Tonight's nominal slot is still eligible for delivery tomorrow morning.
  await check(11, 23);
  await check(12, 6, 59);
  expect(notices).toHaveLength(1);
  await check(12, 7);
  expect(notices).toHaveLength(2);
});

test("editing the time after an overnight delivery cannot send another summary today", async () => {
  const { workspace, store, notices, check, makeSummary } = await fixture();
  await workspace.setDailySummaryTime("23:00:00");
  await workspace.setQuietHours({ start: "22:00:00", end: "07:00:00" });
  await workspace.addTask({ title: "Workshop", due: { date: "2026-12-11", time: null } });

  await check(10, 23);
  await check(11, 7);
  expect(notices).toEqual(["Today: Workshop"]);
  await workspace.setDailySummaryTime("09:00:00");
  await check(11, 9);
  await makeSummary().check();
  expect(notices).toEqual(["Today: Workshop"]);
  expect((await store.loadDevice()).meta).toContainEqual({
    id: DAILY_SUMMARY,
    seq: 1,
    summaryDay: "2026-12-11",
  });

  await check(12, 9);
  expect(notices).toEqual(["Today: Workshop", "Overdue: Workshop"]);
});

test("notification permission denial does not consume the summary and disabling stops it", async () => {
  const { workspace, store, notices, check, allow } = await fixture();
  await workspace.setDailySummaryTime("09:00:00");
  await workspace.addTask({ title: "Post the letter", due: { date: "2026-12-10", time: null } });
  allow(false);
  await check(10, 9);
  expect((await store.loadDevice()).meta).toEqual([]);
  allow(true);
  await check(10, 9, 1);
  expect(notices).toEqual(["Today: Post the letter"]);
  await workspace.setDailySummaryTime();
  await check(11, 9);
  expect(notices).toHaveLength(1);
});

test("the Android schedule includes three civil days even when the workspace is empty", async () => {
  const day = new Date(2026, 11, 10, 8, 59);
  expect(androidSummary([], undefined, {}, day)).toBeUndefined();
  expect(androidSummary([], "09:00:00", {}, day)).toEqual({
    time: "09:00:00",
    days: [9, 10, 11].map((date) => {
      const day = `2026-12-${String(date).padStart(2, "0")}`;
      return { day, localAt: `${day}T09:00:00`, body: "" };
    }),
  });
});
