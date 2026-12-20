import {
  apiRoutes,
  type PairedDeletionTarget,
  type PairedLabelRequest,
  type PairedTaskCompletion,
  type PairedTaskCreate,
  type PairedTaskLink,
  type PairedTaskNotes,
  type PairedTaskPlanning,
  type PairedTaskTitle,
  type PairedTimeRequest,
  type PairedTimeSnapshot,
  type PushChange,
  pairedTimeSnapshotSchema,
  type SyncResponse,
  syncRequestSchema,
  syncResponseSchema,
  syncStatusSchema,
} from "@taskies/contracts";
import { AuthError, isStep, setupStatus, signIn, wipe } from "@web/sync/auth";
import type { PlanningField } from "@web/sync/milestones-planning";
import { type OccurrenceEdit, occurrence } from "@web/sync/milestones-recurrence";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

export class PeerError extends Error {
  constructor(
    message: string,
    readonly status = 0
  ) {
    super(message);
    this.name = "PeerError";
  }
}

/** Canonical server identity for a user-entered address (domain model/link.rs). */
export function peerBase(address: string): string {
  const value = address.trim();
  const invalid = new PeerError(
    "Enter an HTTPS server address without credentials, query or fragment."
  );
  if (
    !/^https?:\/\/[^/]+/i.test(value) ||
    /[?#\\]|\p{Cc}/u.test(value) ||
    value.split("/")[2].includes("@")
  )
    throw invalid;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw invalid;
  const base = url.href.replace(/\/+$/, "");
  if (base.length > 2048) throw invalid;
  return base;
}

export type PeerPush = PushChange & {
  completionFor?: { server: string; id: string };
  titleFor?: { server: string; id: string };
  notesFor?: { server: string; id: string };
  planningFor?: { server: string; id: string; field: PlanningField };
  deletionFor?: { server: string; id: string };
};
export type MilestonesTaskCreate = {
  projectId: string;
  title: string;
  taskiesServer: string;
  taskiesOwner: string;
  taskiesId: string;
  createdAt: number;
};

export type MilestonesLabelEdit = {
  labelId: string;
  base: number;
  taskId: string;
  taskBase: number;
  taskiesServer: string;
  taskiesTaskId: string;
  taskiesLabelId: string;
  linked: boolean;
  assignProjectId?: string;
};

const milestoneLabel = z.object({
  id: z.uuidv7(),
  name: z.string().min(1),
  projectId: z.uuidv7().nullable(),
  links: z.array(z.object({ app: z.literal("taskies"), server: z.string(), id: z.string() })),
});

type PeerApp = "habits" | "milestones";
const capability = z.discriminatedUnion("app", [
  z.object({ app: z.literal("habits"), enabled: z.literal(true) }),
  z.object({
    app: z.literal("milestones"),
    enabled: z.literal(true),
    mode: z.literal("pull"),
    referenceWrites: z.boolean().optional(),
    completionWrites: z.boolean().optional(),
    leafCompletionWrites: z.boolean().optional(),
    recurrenceWrites: z.boolean().optional(),
    titleWrites: z.boolean().optional(),
    notesWrites: z.boolean().optional(),
    timeWrites: z.boolean().optional(),
    labelLinks: z.boolean().optional(),
    planningWrites: z.boolean().optional(),
    deletionWrites: z.boolean().optional(),
    pairedTaskCreates: z.boolean().optional(),
    projectPreviews: z.boolean().optional(),
  }),
]);
function pairingFeatures(status: z.infer<typeof capability>) {
  if (status.app !== "milestones") return { createsTasks: false };
  return {
    createsTasks: status.pairedTaskCreates === true,
    ...(status.projectPreviews && { projectPreviews: true as const }),
  };
}

const names = { habits: "Habits", milestones: "Milestones" } as const;
const collections = {
  habits: new Set(["habits", "completions"]),
  milestones: new Set(["projects", "tasks", "labels"]),
};
const account = z.object({
  data: z.object({
    id: z
      .string()
      .min(1)
      .refine((id) => id.trim() === id),
    pending: z.literal(false),
    disabled: z.literal(false).optional(),
  }),
});
function key({ kind, id }: Pick<PushChange, "kind" | "id">): string {
  return JSON.stringify([kind, id]);
}

type Change = Pick<PushChange, "kind" | "id" | "data">;

function projectPreviewChange(change: Change, projectId: string): boolean {
  if (change.kind === "projects") return change.id === projectId;
  return (
    change.kind === "tasks" &&
    (change.data === null ||
      z.object({ projectId: z.literal(projectId) }).safeParse(change.data).success)
  );
}

type Valid = (change: Change) => boolean;

function valid(app: PeerApp, { kind, id, data }: Change): boolean {
  return (
    collections[app].has(kind) &&
    /^[a-zA-Z0-9._~-]{1,200}$/.test(id) &&
    id !== "." &&
    id !== ".." &&
    (data === null || (typeof data === "object" && !Array.isArray(data) && data.id === id))
  );
}

function checkRejected(
  page: SyncResponse,
  pending: Set<string>,
  valid: Valid,
  invalid: PeerError
): void {
  for (const change of page.rejected) {
    if (!pending.delete(key(change))) throw invalid;
    if (change.reason === "conflict") {
      if (!change.current?.seq || !valid({ ...change, data: change.current.data })) throw invalid;
    } else if (change.reason !== "invalid" || change.current) throw invalid;
  }
  if (pending.size) throw invalid;
}

// Accepted revisions may exceed the cursor on a partial page. A conflict
// winner can also appear in pull, or be older than the requested cursor.
function checkPage(
  page: SyncResponse,
  cursor: number,
  pending: Set<string>,
  valid: Valid,
  invalid: PeerError
): void {
  if (page.cursor < cursor || (page.more && page.cursor === cursor) || page.pull.length > 1000)
    throw invalid;
  const accepted = new Set<string>();
  for (const change of page.accepted) {
    if (
      !pending.delete(key(change)) ||
      change.seq <= cursor ||
      (!page.more && change.seq > page.cursor)
    )
      throw invalid;
    accepted.add(key(change));
  }
  checkRejected(page, pending, valid, invalid);
  checkPull(page, cursor, accepted, valid, invalid);
}

function checkPull(
  page: SyncResponse,
  cursor: number,
  seen: Set<string>,
  valid: Valid,
  invalid: PeerError
): void {
  let previous = cursor;
  for (const row of page.pull) {
    if (!valid(row) || seen.has(key(row)) || row.seq <= previous || row.seq > page.cursor)
      throw invalid;
    seen.add(key(row));
    previous = row.seq;
  }
}

export class Peer {
  private readonly server: string;

  constructor(
    server: string,
    private readonly signal: AbortSignal,
    private readonly fetcher: Fetch = (url, init) => fetch(url, init),
    private readonly app: PeerApp = "habits"
  ) {
    this.server = peerBase(server);
  }

  private get name() {
    return names[this.app];
  }

  private failure(status: number): PeerError {
    if (status === 401) return new PeerError(`Sign in to ${this.name} again.`, status);
    if (status === 403)
      return new PeerError(`This ${this.name} server does not allow the link.`, status);
    return new PeerError(
      `Could not connect to ${this.name}. Check the server and try again.`,
      status
    );
  }

  private readonly request: Fetch = async (url, init) => {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]);
    // Tauri uses maxRedirections instead of the browser's redirect option.
    const options = {
      ...init,
      signal,
      maxRedirections: 0,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    } as const;
    try {
      signal.throwIfAborted();
      const response = await this.fetcher(url, options);
      signal.throwIfAborted();
      if (response.ok && !response.redirected) return response;
      // Do not pass an untrusted error body to auth (including its rekey logs).
      await response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: response.redirected ? 502 : response.status });
    } catch {
      throw this.failure(0);
    }
  };

  private async json(path: string, init: RequestInit): Promise<unknown> {
    const response = await this.request(this.server + path, init);
    if (!response.ok) throw this.failure(response.status);
    const data: unknown = await response.json().catch(() => {
      throw new PeerError(`Could not read the ${this.name} response.`);
    });
    if (this.signal.aborted) throw this.failure(0);
    return data;
  }

  async occurrence(token: string, task: string, edit?: OccurrenceEdit) {
    try {
      const response = await this.json(`/api/v1/tasks/${encodeURIComponent(task)}/occurrence`, {
        method: edit ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(edit ? { "Content-Type": "application/json" } : {}),
        },
        body: edit ? JSON.stringify(edit) : undefined,
      });
      return occurrence.parse(response);
    } catch (error) {
      const status = error instanceof PeerError ? error.status : 0;
      if (status === 401) throw new PeerError("Sign in to Taskies again.", status);
      throw new PeerError("Could not sync this recurring task with Taskies.", status);
    }
  }

  async mirrorTitle(token: string, title: PairedTaskTitle) {
    const auth = { Authorization: `Bearer ${token}` };
    const request = (path: string, init: RequestInit) =>
      this.json(path, init).catch((failure: unknown) => {
        const status = failure instanceof PeerError ? failure.status : 0;
        throw new PeerError(
          status === 401 ? "Sign in to Taskies again." : "Could not sync the title with Taskies.",
          status
        );
      });
    const status = await request(apiRoutes.syncStatus, { headers: auth });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedTitleWrites)
      throw new PeerError("This Taskies server does not support paired title writes.");
    const response = await request(apiRoutes.sync, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedTitle: title }),
    });
    const result = syncResponseSchema.parse(response);
    const [accepted] = result.accepted;
    if (
      result.rejected.length ||
      result.accepted.length !== 1 ||
      accepted.kind !== "tasks" ||
      accepted.id !== title.id ||
      accepted.seq < title.base
    )
      throw new PeerError(
        "The Taskies title changed during sync. Refresh the link and try again.",
        409
      );
    return accepted.seq;
  }

  async ownPairedTime(token: string, target: PairedTimeRequest) {
    const headers = { Authorization: `Bearer ${token}` };
    const status = await this.accountRequest(apiRoutes.syncStatus, { headers });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedTimeReads)
      throw new PeerError("This Taskies server does not support paired time snapshots.");
    const response = await this.json(apiRoutes.pairedTime, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(target),
    }).catch((failure: unknown) => {
      if (failure instanceof PeerError && failure.status === 422)
        throw new PeerError(
          "Time sync needs both task links and supports up to 250 entries per task.",
          422
        );
      throw failure;
    });
    const { data } = z.object({ data: pairedTimeSnapshotSchema }).parse(response);
    if (
      data.taskId !== target.id ||
      new Set(data.entries.map(({ id }) => id)).size !== data.entries.length
    )
      throw new PeerError("Taskies did not return a complete time snapshot.");
    return data;
  }

  async ownPairedLabel(token: string, selected: PairedLabelRequest) {
    const response = await this.accountRequest(apiRoutes.pairedLabel, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(selected),
    });
    this.selectedLabelSequence(response, selected.id, selected.base);
  }

  async milestonesLabels(token: string, projectId: string) {
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Taskies-Link": "1",
    };
    let cursor = 0;
    const labels = new Map<string, z.infer<typeof milestoneLabel> & { seq: number }>();
    for (let index = 0; index < 200; index++) {
      const result = await this.json(apiRoutes.sync, {
        method: "POST",
        headers,
        body: JSON.stringify({ cursor, labelsProjectId: projectId }),
      });
      const page = syncResponseSchema.parse(result);
      const invalid = new PeerError("Milestones returned invalid label choices.");
      checkPage(
        page,
        cursor,
        new Set(),
        (entry) => entry.kind === "labels" && valid("milestones", entry),
        invalid
      );
      for (const entry of page.pull) {
        const label = milestoneLabel.parse(entry.data);
        if (label.projectId !== null && label.projectId !== projectId) throw invalid;
        labels.set(label.id, { ...label, seq: entry.seq });
      }
      if (!page.more) return [...labels.values()];
      cursor = page.cursor;
    }
    throw new PeerError("Milestones returned too many labels to review.");
  }

  async writeMilestonesLabel(token: string, selected: MilestonesLabelEdit) {
    const result = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Taskies-Link": "1",
      },
      body: JSON.stringify({ pairedLabel: selected }),
    });
    if (selected.assignProjectId) {
      const sequence = this.selectedTaskSequence(result, selected.taskId, "Milestones");
      if (sequence < selected.taskBase)
        throw new PeerError("Milestones returned an older label assignment confirmation.");
    } else this.selectedLabelSequence(result, selected.labelId, selected.base);
  }

  private selectedLabelSequence(response: unknown, id: string, base: number) {
    const result = syncResponseSchema.parse(response);
    const [accepted] = result.accepted;
    if (
      result.rejected.length ||
      result.pull.length ||
      result.more ||
      result.accepted.length !== 1 ||
      accepted.kind !== "labels" ||
      accepted.id !== id ||
      accepted.seq < base
    )
      throw new PeerError("The selected label changed. Reload the label choices and retry.");
  }

  async importMilestonesTime(
    token: string,
    target: { taskId: string; base: number; taskiesServer: string },
    source: PairedTimeSnapshot
  ) {
    const { taskId: taskiesId, ...snapshot } = source;
    const response = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Taskies-Link": "1",
      },
      body: JSON.stringify({ pairedTime: { ...target, ...snapshot, taskiesId } }),
    });
    const seq = this.selectedTaskSequence(response, target.taskId, "Milestones");
    if (seq < target.base)
      throw new PeerError("Milestones did not confirm the time snapshot.", 409);
    return seq;
  }

  async mirrorNotes(token: string, selected: PairedTaskNotes) {
    const headers = { Authorization: `Bearer ${token}` };
    const status = await this.accountRequest(apiRoutes.syncStatus, { headers });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedNotesWrites)
      throw new PeerError("This Taskies server does not support paired notes edits.");
    const response = await this.accountRequest(apiRoutes.sync, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedNotes: selected }),
    });
    const sequence = this.selectedTaskSequence(response, selected.id, "Taskies");
    if (sequence < selected.base)
      throw new PeerError("Taskies did not confirm the notes edit.", 409);
    return sequence;
  }

  async mirrorCompletion(token: string, selected: PairedTaskCompletion) {
    const headers = { Authorization: `Bearer ${token}` };
    const status = await this.accountRequest(apiRoutes.syncStatus, { headers });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedCompletionWrites)
      throw new PeerError("This Taskies server does not support paired completion edits.");
    const response = await this.accountRequest(apiRoutes.sync, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedCompletion: selected }),
    });
    const sequence = this.selectedTaskSequence(response, selected.id, "Taskies");
    if (sequence < selected.base)
      throw new PeerError("Taskies did not confirm the completion edit.", 409);
    return sequence;
  }

  async mirrorPlanning(token: string, selected: PairedTaskPlanning) {
    const headers = { Authorization: `Bearer ${token}` };
    const status = await this.accountRequest(apiRoutes.syncStatus, { headers });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedPlanningWrites)
      throw new PeerError("This Taskies server does not support paired planning edits.");
    const response = await this.accountRequest(apiRoutes.sync, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedPlanning: selected }),
    });
    return this.selectedTaskSequence(response, selected.id, "Taskies");
  }

  async ownDeletionState(token: string, target: PairedDeletionTarget) {
    const headers = { Authorization: `Bearer ${token}` };
    const status = await this.accountRequest(apiRoutes.syncStatus, { headers });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedDeletionWrites)
      throw new PeerError("This Taskies server does not support paired deletions.");
    const response = await this.accountRequest(apiRoutes.sync, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedDeletionState: target }),
    });
    return this.deletionState(response, target.id);
  }

  async milestonesDeletionState(
    token: string,
    target: { taskId: string; server: string; id: string }
  ) {
    const response = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Taskies-Link": "1",
      },
      body: JSON.stringify({ pairedDeletionState: target }),
    });
    return this.deletionState(response, target.taskId);
  }

  async deleteOwnPairedTask(token: string, target: PairedDeletionTarget, base: number) {
    const response = await this.accountRequest(apiRoutes.sync, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedDelete: { target, base } }),
    });
    return this.selectedTaskSequence(response, target.id, "Taskies");
  }

  private deletionState(response: unknown, id: string) {
    const result = syncResponseSchema.parse(response);
    const [record] = result.pull;
    if (result.more || result.accepted.length || result.rejected.length || result.pull.length > 1)
      throw new PeerError("The server returned an invalid paired deletion state.");
    if (!record) return undefined;
    if (
      record.kind !== "tasks" ||
      record.id !== id ||
      record.seq <= 0 ||
      (record.data !== null && !z.object({ id: z.literal(id) }).safeParse(record.data).success)
    )
      throw new PeerError("The server returned an unrelated paired deletion state.");
    return { seq: record.seq, deleted: record.data === null };
  }

  async createPairedTask(token: string, expectedId: string, selected: PairedTaskCreate) {
    const auth = { Authorization: `Bearer ${token}` };
    const status = await this.json(apiRoutes.syncStatus, { headers: auth }).catch(
      (failure: unknown) => {
        const status = failure instanceof PeerError ? failure.status : 0;
        if (status === 401) throw new PeerError("Sign in to Taskies again.", status);
        throw new PeerError("Could not check task creation on this Taskies server.", status);
      }
    );
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedTaskCreates)
      throw new PeerError("This Taskies server cannot create tasks from Milestones.");
    const response = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedCreate: selected }),
    }).catch((failure: unknown) => {
      const status = failure instanceof PeerError ? failure.status : 0;
      if (status === 401) throw new PeerError("Sign in to Taskies again.", status);
      if (status === 422)
        throw new PeerError("The matching Taskies task conflicts with this selection.", status);
      if (status === 404)
        throw new PeerError("The selected Taskies project is unavailable.", status);
      throw new PeerError(
        "Could not create the task in Taskies. Retry to recover the link.",
        status
      );
    });
    const result = syncResponseSchema.parse(response);
    const [accepted] = result.accepted;
    if (
      result.rejected.length ||
      result.accepted.length !== 1 ||
      accepted.kind !== "tasks" ||
      accepted.id !== expectedId ||
      accepted.seq <= 0
    )
      throw new PeerError("Taskies did not return the selected task.");
    return accepted.seq;
  }

  async createMilestonesTask(token: string, expectedId: string, selected: MilestonesTaskCreate) {
    const response = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Taskies-Link": "1",
      },
      body: JSON.stringify({ pairedCreate: selected }),
    });
    this.selectedTaskSequence(response, expectedId, "Milestones");
  }

  async requirePairedTaskLinks(token: string) {
    const authorise = { Authorization: `Bearer ${token}` };
    const status = await this.accountRequest(apiRoutes.syncStatus, { headers: authorise });
    if (!z.object({ data: syncStatusSchema }).parse(status).data.pairedTaskLinkWrites)
      throw new PeerError("This Taskies server cannot finish a Milestones task creation.");
  }

  async addPairedTaskLink(token: string, selected: PairedTaskLink) {
    const response = await this.accountRequest(apiRoutes.sync, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pairedLink: selected }),
    });
    return this.selectedTaskSequence(response, selected.id, "Taskies");
  }

  private selectedTaskSequence(response: unknown, id: string, name: string) {
    const result = syncResponseSchema.parse(response);
    const [accepted] = result.accepted;
    if (
      result.rejected.length ||
      result.accepted.length !== 1 ||
      accepted.kind !== "tasks" ||
      accepted.id !== id ||
      accepted.seq <= 0
    )
      throw new PeerError(`${name} did not confirm the selected task.`);
    return accepted.seq;
  }

  private accountRequest(path: string, init: RequestInit) {
    return this.json(path, init).catch((failure: unknown) => {
      const status = failure instanceof PeerError ? failure.status : 0;
      if (status === 401) throw new PeerError("Sign in to Taskies again.", status);
      if (status === 404 || status === 422)
        throw new PeerError(
          "The selected Taskies task or link changed. Refresh and retry.",
          status
        );
      throw new PeerError(
        "Could not sync the selected link with Taskies. Retry to finish linking.",
        status
      );
    });
  }

  async enabled() {
    const result = await this.json("/api/v1/links/taskies", { method: "GET" });
    const parsed = capability.safeParse(result);
    if (!parsed.success || parsed.data.app !== this.app) throw this.failure(403);
    return parsed.data;
  }

  async pair(
    username: string,
    password: string,
    requireWrites = false
  ): Promise<{ token: string; userId: string; createsTasks?: boolean; projectPreviews?: true }> {
    const capabilities = await this.enabled();
    if (requireWrites && (capabilities.app !== "milestones" || !capabilities.referenceWrites))
      throw this.failure(403);
    try {
      const setup = await setupStatus(this.server, this.request);
      if (setup.needsSetup || !setup.methods.includes("password"))
        throw new PeerError(`${this.name} password sign-in is unavailable.`);
      const signed = await signIn(this.server, { username, password }, this.request);
      wipe(signed);
      signed.rekey?.drop();
      const { outcome } = signed;
      if (isStep(outcome))
        throw new PeerError(`This ${this.name} account requires another sign-in step.`);
      if (
        this.signal.aborted ||
        outcome.user.pending ||
        !outcome.user.id ||
        outcome.user.id.trim() !== outcome.user.id
      )
        throw this.failure(403);
      return {
        token: outcome.token,
        userId: outcome.user.id,
        ...pairingFeatures(capabilities),
      };
    } catch (error) {
      if (error instanceof AuthError) {
        if (error.status === 401)
          throw new PeerError(`Check your ${this.name} username and password.`, 401);
        throw this.failure(error.status);
      }
      throw error;
    }
  }

  async subject(token: string): Promise<string> {
    const result = await this.json(apiRoutes.me, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    const user = account.safeParse(result);
    if (!user.success) throw this.failure(401);
    return user.data.data.id;
  }

  async exchange(
    token: string,
    cursor: number,
    push: PeerPush[],
    taskId?: string,
    projectId?: string
  ): Promise<SyncResponse> {
    const request = syncRequestSchema.safeParse({ cursor, push });
    const pending = new Set(push.map(key));
    const validChange = (change: Change) =>
      valid(this.app, change) &&
      (!taskId || (change.kind === "tasks" && change.id === taskId)) &&
      (!projectId || projectPreviewChange(change, projectId));
    if (
      projectId &&
      (this.app !== "milestones" || push.length || !z.uuidv7().safeParse(projectId).success)
    )
      throw new PeerError("Select a valid Milestones project for a read-only preview.");
    if (taskId && (this.app !== "milestones" || !z.uuidv7().safeParse(taskId).success))
      throw new PeerError("Select a valid Milestones task.");
    if (this.app === "milestones" && push.length && !taskId)
      throw new PeerError("The Milestones preview is read-only.");
    if (!request.success || pending.size !== push.length || !push.every(validChange))
      throw new PeerError(`Invalid ${this.name} changes.`);
    const result = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "X-Taskies-Link": "1",
      },
      body: JSON.stringify({
        ...request.data,
        taskId,
        projectId,
        push: request.data.push?.map((row, index) => ({
          ...row,
          completionFor: push[index].completionFor,
          titleFor: push[index].titleFor,
          notesFor: push[index].notesFor,
          planningFor: push[index].planningFor,
          deletionFor: push[index].deletionFor,
        })),
      }),
    });
    const parsed = syncResponseSchema.safeParse(result);
    const invalid = new PeerError(`${this.name} returned an invalid sync response.`);
    if (!parsed.success || (taskId && parsed.data.more)) throw invalid;
    checkPage(parsed.data, cursor, pending, validChange, invalid);
    return parsed.data;
  }

  async logout(token: string): Promise<void> {
    const response = await this.request(this.server + apiRoutes.logout, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw this.failure(response.status);
  }
}
