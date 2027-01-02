import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import type { Account } from "@taskies/wasm";
import { answerMcp } from "@taskies/wasm/tools";
import { loadTestDomain, loadTestTools } from "@test/domain";
import {
  accountGrant,
  conversationKey,
  DEVICE_INBOX,
  forgetAssistant,
  grants,
  LOCAL,
  providerKey,
  type Scope,
  scopeVersion,
  setGrants,
  visible,
} from "@web/assistant/access";
import { Assistant, hiddenProjects, MAX_ROUNDS } from "@web/assistant/assistant";
import { type Answer, HELPER_LABEL, type Proposal, Toolbox } from "@web/assistant/tools";
import type { Provider, Reply, Request, Turn } from "@web/assistant/types";
import { MemoryStore } from "@web/store/memory";
import { defaultOptions } from "@web/views/options";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestTools();
});

/** Local storage in memory. */
function memory(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
  };
}

/** A provider that plays back replies and records what it was sent. */
class Script implements Provider {
  sent: Request[] = [];
  constructor(private readonly replies: Reply[]) {}
  async reply(request: Request): Promise<Reply> {
    this.sent.push(structuredClone({ ...request, onText: undefined, signal: undefined }));
    const next = this.replies.shift() ?? { text: "Done.", calls: [], stop: "done" };
    request.onText?.(next.text);
    return next;
  }
}

let workspace: Workspace;
let storage: Storage;

beforeEach(async () => {
  let next = 0;
  workspace = await Workspace.open(
    new MemoryStore(),
    () => 1_000,
    () => `id-${++next}`
  );
  storage = memory();
});

const yes = async () => true;
const account = (id: string, state: unknown = {}): Account => ({
  id,
  kind: "taskies",
  name: id,
  username: "",
  url: `https://${id}.example`,
  state,
  createdAt: 1,
  updatedAt: 1,
  order: 0,
});
const work = account("work");
const other = account("other");
const helper = (source = work) =>
  providerKey(source, { id: source.id, kind: "compatible", name: "Team", model: "model" });
const local = (): Scope => ({
  source: work,
  accounts: [work],
  allowed: new Set([LOCAL, DEVICE_INBOX]),
  hidden: hiddenProjects(storage),
});
function open(read: () => Scope = local) {
  return new Assistant(
    new Toolbox(workspace, answerMcp, read),
    conversationKey(helper(read().source)),
    () => scopeVersion(read()),
    storage
  );
}

describe("AI helper", () => {
  test("runs a tool, sends the result back, and keeps the answer", async () => {
    const script = new Script([
      {
        text: "",
        calls: [{ id: "c1", name: "add_task", input: { text: "Water plants" } }],
        stop: "tools",
      },
      { text: "Added it.", calls: [], stop: "done" },
    ]);
    const assistant = open();
    let streamed = "";
    await assistant.send(script, "Add water plants", {
      confirm: yes,
      onText: (delta) => {
        streamed += delta;
      },
    });
    expect(workspace.getState().tasks.map((task) => task.title)).toEqual(["Water plants"]);
    expect(workspace.getState().undo?.label).toBe(HELPER_LABEL);
    expect(script.sent[0]?.tools.some((tool) => tool.name === "delete_task")).toBe(true);
    const results = script.sent[1]?.turns.at(-1);
    expect(results?.role).toBe("tools");
    expect(JSON.stringify(results)).toContain("Water plants");
    expect(streamed).toBe("Added it.");
    expect(assistant.current().actions).toHaveLength(1);
    // The conversation survives a restart.
    expect(open().current().turns).toHaveLength(4);
  });

  test("a delete waits for the person; declining changes nothing", async () => {
    const task = await workspace.addTask({ title: "Keep me" });
    const proposals: Proposal[] = [];
    const script = new Script([
      {
        text: "",
        calls: [{ id: "c1", name: "delete_task", input: { id: task.id } }],
        stop: "tools",
      },
    ]);
    const assistant = open();
    await assistant.send(script, "Delete it", {
      confirm: async (proposal) => {
        proposals.push(proposal);
        return false;
      },
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.records).toMatchObject([{ action: "delete", name: "Keep me" }]);
    expect(workspace.task(task.id)).toBeDefined();
    expect(JSON.stringify(script.sent[1]?.turns.at(-1))).toContain("declined");
    expect(assistant.current().actions[0]?.applied).toBe(false);
  });

  test("a reload during approval can continue with complete tool history", async () => {
    const keep = await workspace.addTask({ title: "Keep me" });
    const script = new Script([
      {
        text: "I'll update the list.",
        calls: [
          { id: "added", name: "add_task", input: { text: "Water plants" } },
          { id: "waiting", name: "delete_task", input: { id: keep.id } },
        ],
        stop: "tools",
      },
    ]);
    const controller = new AbortController();
    let waiting = () => {};
    const approvalShown = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    let answer = (_: boolean) => {};
    const approval = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    const sending = open().send(script, "Update the list", {
      confirm: (proposal) => {
        if (proposal.tool === "add_task") return yes();
        waiting();
        return approval;
      },
      signal: controller.signal,
    });
    await approvalShown;
    controller.abort();
    const reopened = open();
    answer(false);
    await sending;

    const next = new Script([]);
    await reopened.send(next, "What changed?", { confirm: yes });
    expect(next.sent[0]?.turns[2]).toMatchObject({
      role: "tools",
      results: [
        { id: "added", isError: false },
        { id: "waiting", isError: true, text: expect.stringContaining("result was confirmed") },
      ],
    });
    expect(next.sent[0]?.turns[3]).toEqual({ role: "user", text: "What changed?" });
    expect(reopened.current().actions).toMatchObject([{ tool: "add_task", applied: true }]);
    expect(workspace.task(keep.id)).toBeDefined();
  });

  test("repairs an older saved conversation with an unanswered tool call", async () => {
    storage.setItem(
      conversationKey(helper()),
      JSON.stringify({
        version: scopeVersion(local()),
        turns: [
          { role: "user", text: "Add milk" },
          {
            role: "assistant",
            text: "",
            calls: [{ id: "unanswered", name: "add_task", input: { text: "Milk" } }],
          },
          { role: "user", text: "Are you still there?" },
        ],
        actions: [],
      })
    );
    const script = new Script([]);
    await open().send(script, "Hello", { confirm: yes });
    expect(script.sent[0]?.turns[2]).toMatchObject({
      role: "tools",
      results: [{ id: "unanswered", isError: true }],
    });
    expect(workspace.getState().tasks).toHaveLength(0);
  });

  test("hidden projects stay out of what the tools read", async () => {
    const project = await workspace.addProject({ name: "Private" });
    await workspace.addTask({ title: "Secret", projectId: project.id });
    await workspace.addTask({ title: "Open" });
    storage.setItem("taskies.assistant.hidden", JSON.stringify([project.id]));
    const toolbox = new Toolbox(workspace, answerMcp, local);
    const titles = toolbox
      .records()
      .filter((record) => record.kind === "tasks")
      .map((record) => (record.data as { title: string }).title);
    expect(titles).toEqual(["Open"]);
  });

  test("stops after too many rounds", async () => {
    const loop: Reply = {
      text: "",
      calls: [{ id: "c", name: "get_today", input: {} }],
      stop: "tools",
    };
    const script = new Script(Array.from({ length: MAX_ROUNDS + 2 }, () => loop));
    const assistant = open();
    await assistant.send(script, "Loop", { confirm: yes });
    expect(script.sent).toHaveLength(MAX_ROUNDS);
    const last = assistant.current().turns.at(-1);
    expect(last?.role === "assistant" && last.text).toContain("too many steps");
  });

  test("keeps only the latest whole exchanges and five hundred actions", async () => {
    const turnPairs = Array.from({ length: 100 }, (_, index) => [
      { role: "user", text: `Question ${index}` },
      { role: "assistant", text: `Answer ${index}`, calls: [] },
    ]).flat();
    const actions = Array.from({ length: 500 }, (_, index) => ({
      at: index,
      tool: "add_task",
      summary: `Old action ${index}`,
      applied: true,
    }));
    storage.setItem(
      conversationKey(helper()),
      JSON.stringify({ version: scopeVersion(local()), turns: turnPairs, actions })
    );
    const provider = new Script([
      {
        text: "",
        calls: [{ id: "latest", name: "add_task", input: { text: "Water plants" } }],
        stop: "tools",
      },
    ]);
    const assistant = open();
    await assistant.send(provider, "The latest question", { confirm: async () => false });
    expect(provider.sent[0]?.turns).toHaveLength(199);
    expect(provider.sent[0]?.turns[0]).toEqual({ role: "user", text: "Question 1" });
    expect(assistant.current().turns.length).toBeLessThanOrEqual(200);
    expect(assistant.current().actions).toHaveLength(500);
    expect(assistant.current().actions[0]?.summary).toBe("Old action 1");
    expect(assistant.current().actions.at(-1)).toMatchObject({ applied: false });
    expect(workspace.getState().tasks).toEqual([]);
  });

  test("sends the newest exchanges of a conversation that grew too long", async () => {
    const answer = { role: "assistant", text: "é".repeat(75 * 1024), calls: [] };
    const turns = ["First", "Second", "Third"].flatMap((text) => [{ role: "user", text }, answer]);
    storage.setItem(
      conversationKey(helper()),
      JSON.stringify({ version: scopeVersion(local()), turns, actions: [] })
    );
    const script = new Script([]);
    const assistant = open();
    await assistant.send(script, "Fourth", { confirm: yes });
    const sent = script.sent[0]?.turns ?? [];
    expect(sent.flatMap((turn) => (turn.role === "user" ? [turn.text] : []))).toEqual([
      "Second",
      "Third",
      "Fourth",
    ]);
    expect(assistant.current().turns).toHaveLength(8);
  });

  test("leaves out the oldest results of a message that needs too much room", async () => {
    const answer = { content: [{ text: "x".repeat(150 * 1024) }] };
    const toolbox = new Toolbox(workspace, () => ({ reply: { result: answer }, puts: [] }), local);
    const assistant = new Assistant(toolbox, "chat", () => "1", storage);
    const script = new Script(
      ["c1", "c2", "c3"].map((id) => ({
        text: "",
        calls: [{ id, name: "get_task", input: {} }],
        stop: "tools",
      }))
    );
    await assistant.send(script, "Compare my tasks", { confirm: yes });
    const results = (turns: Turn[] = []) =>
      turns.flatMap((turn) => (turn.role === "tools" ? turn.results : []));
    const sent = results(script.sent[3]?.turns);
    expect(sent.map((result) => result.id)).toEqual(["c1", "c2", "c3"]);
    expect(sent.map((result) => result.text.length > 1024)).toEqual([false, true, true]);
    expect(sent[0]?.text).toContain("Run the tool again");
    expect(results(assistant.current().turns)[0]?.text).toHaveLength(150 * 1024);
  });

  test.each([
    ["whole", 2_000, /^x+$/],
    ["as a note", 400 * 1024, /^The change was made\./],
  ])("leaves out what was read and keeps what was changed %s", async (_name, length, kept) => {
    const answer: Answer = (body, ...rest) => {
      const name = JSON.parse(body).params?.name;
      const { puts } = name === "add_task" ? answerMcp(body, ...rest) : { puts: [] };
      const text = "x".repeat(name === "add_task" ? length : 200 * 1024);
      return { reply: { result: { content: [{ text }] } }, puts };
    };
    const assistant = new Assistant(
      new Toolbox(workspace, answer, local),
      "chat",
      () => "1",
      storage
    );
    const add = { name: "add_task", input: { text: "Water plants" } };
    const read = { name: "get_today", input: {} };
    const script = new Script(
      [
        [{ id: "c1", ...add }],
        [{ id: "c2", ...add }],
        [
          { id: "c3", ...read },
          { id: "c4", ...read },
        ],
      ].map((calls) => ({ text: "", calls, stop: "tools" }))
    );
    let asked = 0;
    const confirm = async () => {
      // An edit from elsewhere refuses the second change.
      if (++asked > 1) await workspace.addTask({ title: "Call" });
      return true;
    };
    await assistant.send(script, "Plan", { confirm });
    const sent = script.sent[3]?.turns.flatMap((turn) =>
      turn.role === "tools" ? turn.results.map((result) => result.text) : []
    );
    expect(sent?.[0]).toMatch(kept);
    expect(sent?.[1]).toContain("the data changed");
    expect(sent?.[2]).toContain("Run the tool again");
  });

  test("clears the action log and keeps the conversation", () => {
    storage.setItem(
      conversationKey(helper()),
      JSON.stringify({
        version: scopeVersion(local()),
        turns: [{ role: "user", text: "Hi" }],
        actions: [{ at: 1, tool: "add_task", summary: "Added", applied: true }],
      })
    );
    const assistant = open();
    assistant.clearActions();
    expect(assistant.current()).toEqual({ turns: [{ role: "user", text: "Hi" }], actions: [] });
    expect(open().current().actions).toEqual([]);
  });
});

describe("provider access", () => {
  test("includes only the selected account until each other source is granted", async () => {
    const home = await workspace.addProject({ name: "Team", account: work.id });
    const extra = await workspace.addProject({ name: "Personal", account: other.id });
    await workspace.addTask({ title: "Work shift", projectId: home.id });
    await workspace.addTask({ title: "Groceries", projectId: extra.id });
    await workspace.addTask({ title: "Inbox item" });
    const scope = {
      source: work,
      accounts: [work, other],
      allowed: new Set<string>(),
      hidden: new Set<string>(),
    };
    const titles = () =>
      visible(workspace.snapshot(), scope)
        .tasks.map((task) => task.title)
        .sort();
    expect(titles()).toEqual(["Work shift"]);
    scope.allowed.add(accountGrant(other));
    expect(titles()).toEqual(["Groceries", "Work shift"]);
    scope.accounts[1] = account(other.id, { vault: "active" });
    expect(titles()).toEqual(["Work shift"]);
    scope.allowed.add(accountGrant(scope.accounts[1]));
    scope.allowed.add(DEVICE_INBOX);
    expect(titles()).toEqual(["Groceries", "Inbox item", "Work shift"]);
    scope.hidden.add(home.id);
    expect(titles()).toEqual(["Groceries", "Inbox item"]);
  });

  test("adds to a permitted project when the Inbox is outside the default scope", async () => {
    const project = await workspace.addProject({ name: "Team", account: work.id });
    const toolbox = new Toolbox(workspace, answerMcp, () => ({
      ...local(),
      allowed: new Set(),
    }));

    const added = await toolbox.run(
      { id: "add", name: "add_task", input: { text: "Write outline", projectId: project.id } },
      yes
    );
    expect(added.result.applied).toBe(true);
    expect(workspace.snapshot().tasks).toMatchObject([
      { title: "Write outline", projectId: project.id },
    ]);

    const missingDestination = await toolbox.run(
      { id: "no-project", name: "add_task", input: { text: "Draft notes" } },
      () => Promise.reject(new Error("A missing project must not ask for approval"))
    );
    expect(missingDestination.result.isError).toBe(true);
    expect(missingDestination.result.text).toContain("Choose a synced project");
    expect(workspace.snapshot().tasks).toHaveLength(1);
  });

  test.each([false, true])(
    "deletes a permitted saved filter with stored options = %s",
    async (stored) => {
      const filter = await workspace.addFilter({ name: "This Week", query: "today" });
      const viewId = `filter:${filter.id}`;
      const settings = { ...defaultOptions(viewId), compact: true };
      if (stored) await workspace.setViewOptions(viewId, settings);
      await workspace.setViewOptions("today", settings);
      const toolbox = new Toolbox(workspace, answerMcp, local);

      const deleted = await toolbox.run(
        { id: "delete", name: "delete_filter", input: { id: filter.id } },
        async (proposal) => {
          expect(proposal.records.map(({ id }) => id)).toEqual(
            stored ? [filter.id, viewId] : [filter.id]
          );
          expect(workspace.savedFilter(filter.id)).toBeDefined();
          return true;
        }
      );

      expect(deleted.result.applied).toBe(true);
      expect(workspace.savedFilter(filter.id)).toBeUndefined();
      expect(workspace.snapshot().views.map(({ id }) => id)).toEqual(["today"]);
    }
  );

  test("refuses a change outside scope before showing a preview", async () => {
    const personal = await workspace.addProject({ name: "Personal", account: other.id });
    const task = await workspace.addTask({ title: "Shopping", projectId: personal.id });
    const scope: Scope = {
      source: work,
      accounts: [work, other],
      allowed: new Set(),
      hidden: new Set(),
    };
    const toolbox = new Toolbox(
      workspace,
      () => ({
        reply: {},
        puts: [
          { kind: "tasks", id: task.id, data: { ...task, title: "Shopping list" }, updatedAt: 2 },
        ],
      }),
      () => scope
    );
    let shown = false;
    const { result } = await toolbox.run(
      { id: "one", name: "update_task", input: {} },
      async () => {
        shown = true;
        return true;
      }
    );
    expect(result.isError).toBe(true);
    expect(shown).toBe(false);
    expect(workspace.task(task.id)?.title).toBe("Shopping");
  });

  test("a single change needs consent and a concurrent edit cancels it", async () => {
    const task = await workspace.addTask({ title: "Weekly planning" });
    const script = new Script([
      {
        text: "",
        calls: [{ id: "one", name: "complete_task", input: { id: task.id } }],
        stop: "tools",
      },
    ]);
    let shown = false;
    await open().send(script, "Complete weekly planning", {
      confirm: async () => {
        shown = true;
        await workspace.updateTask(task.id, { title: "Updated planning" });
        return true;
      },
    });
    expect(shown).toBe(true);
    expect(workspace.task(task.id)?.title).toBe("Updated planning");
    expect(workspace.task(task.id)?.completedAt).toBeNull();
  });

  test("keeps conversations apart and removes associated grants on disconnect", async () => {
    const choice = (source: Account): Scope => ({
      source,
      accounts: [work, other],
      allowed: grants(helper(source), storage),
      hidden: new Set(),
    });
    setGrants(helper(work), new Set([accountGrant(other)]), storage);
    await open(() => choice(work)).send(new Script([]), "Schedule meeting", { confirm: yes });
    const second = open(() => choice(other));
    expect(second.current().turns).toEqual([]);
    await second.send(new Script([]), "Check reminders", { confirm: yes });
    expect(open(() => choice(work)).current().turns[0]).toMatchObject({ text: "Schedule meeting" });
    forgetAssistant(other.id, storage);
    expect(grants(helper(work), storage).size).toBe(0);
    expect(storage.getItem(conversationKey(helper(work)))).toBeNull();
    expect(storage.getItem(conversationKey(helper(other)))).toBeNull();
  });
});

describe("the approval of a change", () => {
  const scope = (): Scope => ({
    source: work,
    accounts: [work, other],
    allowed: new Set([accountGrant(other), LOCAL, DEVICE_INBOX]),
    hidden: new Set(),
  });
  const ask = async (name: string, input: object): Promise<Proposal> => {
    let asked: Proposal | undefined;
    await new Toolbox(workspace, answerMcp, scope).run({ id: "one", name, input }, async (next) => {
      asked = next;
      return false;
    });
    if (!asked) throw new Error(`${name} did not ask`);
    return asked;
  };
  const shown = async (name: string, input: object) =>
    (await ask(name, input)).records.map(({ action, kind, name, fields }) => [
      `${action} ${kind} ${name}`,
      fields,
    ]);

  test("names each task of a bulk update with the old and new value of each field", async () => {
    const rent = await workspace.addTask({
      title: "Pay rent",
      notes: "To DE02 1203 0000 0000 2020 51",
      due: { date: "2027-01-04", time: null },
    });
    const bank = await workspace.addTask({ title: "Call the bank" });
    const changes = { due: "2027-01-11T09:30", notes: "" };
    expect(await shown("update_tasks", { ids: [rent.id, bank.id], ...changes })).toEqual([
      [
        "change tasks Pay rent",
        [
          { name: "Description", before: "To DE02 1203 0000 0000 2020 51", after: undefined },
          { name: "Due Date", before: "Mon 4 Jan 2027", after: "Mon 11 Jan 2027 09:30" },
        ],
      ],
      [
        "change tasks Call the bank",
        [{ name: "Due Date", before: undefined, after: "Mon 11 Jan 2027 09:30" }],
      ],
    ]);
  });

  test("shows every changed field of a task with the old and new value", async () => {
    const team = await workspace.addProject({ name: "Team", account: work.id });
    const next = await workspace.addSection(team.id, "Next");
    const home = await workspace.addProject({ name: "Home", account: other.id });
    const urgent = await workspace.addLabel("urgent");
    const task = await workspace.addTask({
      title: "Water plants",
      projectId: team.id,
      sectionId: next.id,
      labels: [urgent.id],
      priority: 1,
      due: { date: "2027-01-04", time: null },
      reminders: [{ kind: "atDue" }],
    });
    await workspace.updateTask(task.id, { estimateMinutes: 90 });
    const input = {
      id: task.id,
      title: "Water the plants",
      projectId: home.id,
      labels: ["weekly"],
      priority: 4,
      estimateMinutes: 20,
      start: "2027-01-03",
      recurrence: { rule: "FREQ=WEEKLY" },
      reminders: [],
      reminderMode: "nonstop",
    };
    expect(await shown("update_task", input)).toEqual([
      ["add labels weekly", []],
      [
        "change tasks Water plants",
        [
          { name: "Name", before: "Water plants", after: "Water the plants" },
          { name: "Project", before: "work · Team", after: "other · Home" },
          { name: "Section", before: "Next", after: undefined },
          { name: "Start Date", before: undefined, after: "Sun 3 Jan 2027" },
          { name: "Repeat", before: undefined, after: "Every week on Mon" },
          { name: "Priority", before: "1", after: undefined },
          { name: "Labels", before: "urgent", after: "weekly" },
          { name: "Reminders", before: "When due", after: undefined },
          { name: "Ring", before: "Once", after: "Ring until dismissed" },
          { name: "Estimate", before: "1h 30m", after: "20m" },
        ],
      ],
    ]);
  });

  test("names what else changes, such as another timer or the tasks of a label", async () => {
    const home = await workspace.addLabel("home");
    const draft = await workspace.addTask({ title: "Draft", labels: [home.id] });
    const call = await workspace.addTask({ title: "Call" });
    await workspace.startTimer(draft.id);
    expect(await shown("start_timer", { taskId: call.id })).toMatchObject([
      [expect.stringContaining("change timeEntries Draft, "), [{ name: "End", before: undefined }]],
      [expect.stringContaining("add timeEntries Call, "), [{ name: "Task" }, { name: "Start" }]],
    ]);
    expect(await shown("delete_label", { id: home.id })).toEqual([
      ["delete labels home", []],
      ["change tasks Draft", [{ name: "Labels", before: "home", after: undefined }]],
    ]);
  });

  test("shows a completion, a new parent and the note of a time entry", async () => {
    const trip = await workspace.addTask({ title: "Trip" });
    const visa = await workspace.addTask({ title: "Visa" });
    const added = { before: undefined, after: expect.any(String) };
    expect(await shown("complete_task", { id: visa.id })).toEqual([
      ["change tasks Visa", [{ name: "Completed", ...added }]],
    ]);
    expect(await shown("update_task", { id: visa.id, parentId: trip.id })).toEqual([
      ["change tasks Visa", [{ name: "Parent Task", before: undefined, after: "Trip" }]],
    ]);
    const entry = { taskId: visa.id, start: "2026-12-04T09:00", minutes: 30, note: "Photos" };
    expect(await shown("add_time_entry", entry)).toEqual([
      [
        expect.stringContaining("add timeEntries Visa, "),
        [
          { name: "Task", before: undefined, after: "Visa" },
          { name: "Start", ...added },
          { name: "End", ...added },
          { name: "Note", before: undefined, after: "Photos" },
        ],
      ],
    ]);
  });

  test("leaves out fields that stay as they are", async () => {
    const filter = await workspace.addFilter({ name: "Mine", query: "today", color: "" });
    expect(await shown("update_filter", { id: filter.id, favorite: true, color: "sky" })).toEqual([
      [
        "change filters Mine",
        [
          { name: "Color", before: "Default", after: "Sky blue" },
          { name: "Favorite", before: "No", after: "Yes" },
        ],
      ],
    ]);
    expect(await shown("add_filter", { name: "Late", query: "overdue" })).toEqual([
      ["add filters Late", [{ name: "Query", before: undefined, after: "overdue" }]],
    ]);
    const task = await workspace.addTask({ title: "Call", reminders: [{ kind: "atDue" }] });
    expect(await shown("update_task", { id: task.id, title: "Call" })).toEqual([
      ["change tasks Call", []],
    ]);
  });

  test("names the account that a sub-project goes to", async () => {
    const team = await workspace.addProject({ name: "Team", account: work.id });
    const office = await workspace.addProject({ name: "Office", account: work.id });
    const home = await workspace.addProject({ name: "Home", account: "" });
    expect(await ask("add_project", { name: "Garden", parentId: home.id })).toMatchObject({
      destinations: ["Local · Garden"],
      records: [{ name: "Garden", fields: [{ name: "Parent Project", after: "Local · Home" }] }],
    });
    expect(await ask("update_project", { id: team.id, parentId: office.id })).toMatchObject({
      destinations: ["work · Team"],
      records: [{ name: "Team", fields: [{ name: "Parent Project", after: "work · Office" }] }],
    });
  });

  test("names every record that goes with a deleted project", async () => {
    const trip = await workspace.addProject({ name: "Trip" });
    const plan = await workspace.addSection(trip.id, "Plan");
    const visa = await workspace.addTask({
      title: "Visa",
      projectId: trip.id,
      sectionId: plan.id,
    });
    await workspace.addTask({ title: "Photo", projectId: trip.id, parentId: visa.id });
    const names = (await shown("delete_project", { id: trip.id })).map(([name]) => name);
    expect(names.sort()).toEqual([
      "delete projects Trip",
      "delete sections Plan",
      "delete tasks Photo",
      "delete tasks Visa",
    ]);
  });
});

test("shows the destination before a single shared-list edit and rechecks access", async () => {
  const project = await workspace.addProject({ name: "Engineering", account: work.id });
  const task = await workspace.addTask({ title: "Review release", projectId: project.id });
  const shared = account("work", {
    shares: { [project.id]: { role: "owner", owner: "u1", people: [] } },
  });
  const scope: Scope = {
    source: shared,
    accounts: [shared],
    hidden: new Set(),
    allowed: new Set(),
  };
  const toolbox = new Toolbox(workspace, answerMcp, () => scope);
  const call = { id: "one", name: "update_task", input: { id: task.id, title: "Review notes" } };
  const proposal = await toolbox.run(call, async (preview) => {
    expect(preview.destinations).toEqual(["work · Engineering · Shared (owner)"]);
    expect(workspace.task(task.id)?.title).toBe("Review release");
    scope.hidden.add(project.id);
    return true;
  });
  expect(proposal.result.isError).toBe(true);
  expect(workspace.task(task.id)?.title).toBe("Review release");
  scope.hidden.clear();
  const accepted = await toolbox.run(call, yes);
  expect(accepted.action?.applied).toBe(true);
  expect(workspace.task(task.id)?.title).toBe("Review notes");
});

test("a provider change leaves previous history out of the next conversation", async () => {
  await open().send(new Script([]), "First conversation", { confirm: yes });
  const replacement = { ...work, url: "https://another.example" };
  const fresh = open(() => ({ ...local(), source: replacement, accounts: [replacement] }));
  expect(fresh.current()).toEqual({ turns: [], actions: [] });
});

test("changing permission while the model responds stops the next round", async () => {
  const scope = local();
  const assistant = open(() => scope);
  const provider: Provider = {
    async reply() {
      scope.allowed.clear();
      return { text: "Done", calls: [], stop: "done" };
    },
  };
  await expect(assistant.send(provider, "Plan my day", { confirm: yes })).rejects.toThrow(
    "access changed"
  );
  expect(open(() => scope).current().turns).toEqual([]);
});
