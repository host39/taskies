// The CalDAV adapter (`docs/sync.md`, "Adapter API"). Every protocol decision (bodies, parsing,
// sync plans, conflict rules, the VTODO mapping) is in `@taskies/wasm/caldav`; this module does
// the HTTP with `fetch` and Basic auth, and keeps one `SyncState` per calendar in the account.
// A project that joins the account without a calendar (new, or moved in) gets one made with
// MKCALENDAR in the next run, which then pushes its tasks. Renaming or recolouring a project
// changes its calendar with PROPPATCH.

import { createProject, type Label, type Project, type Reminder, type Task } from "@taskies/wasm";
import {
  type Collection,
  calendarHref,
  calendarsBody,
  canonicalHref,
  confirmPush,
  type Outgoing as DavOutgoing,
  type DavRequest,
  type DavResponse,
  displayReminders,
  errorCondition,
  etagsBody,
  homeBody,
  homeHref,
  isStale,
  isTokenInvalid,
  joinHref,
  loadCaldav,
  type Mapping,
  type Multistatus,
  mergePull,
  mkcalendarBody,
  multigetBody,
  newSyncState,
  type Pull,
  parseMultistatus,
  planListing,
  planPush,
  planSync,
  principalBody,
  principalHref,
  proppatchBody,
  readTask,
  refusedProperties,
  resolveConflict,
  type SyncState,
  syncBody,
  taskCalendars,
  writeTask,
} from "@taskies/wasm/caldav";
import { newId } from "@web/ids";
import { log } from "@web/logging";
import { type Change, syncKey } from "@web/store/types";
import { CalendarIds } from "@web/sync/calendar-ids";
import { basic, DavClient, DavHttpError } from "@web/sync/dav";
import { sameCalendarCopy } from "@web/sync/icalendar-equivalence";
import {
  type Adapter,
  type CurrentChange,
  chunks,
  type Fetch,
  type Outgoing,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";
import { colorHex } from "@web/views/colors";
import { sameReminder } from "@web/views/defaults";

/** Where the settings page sends users whose CalDAV server does not allow this site. */
export const CORS_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md#caldav";

/** What sync does and where sign-in secrets are kept, for "Learn More" in Settings. */
export const SYNC_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md";

/**
 * One synced task calendar and the project it maps to. `name` and `color` are the project's
 * name and colour last written to the calendar (or read from it); a project that differs gets a
 * PROPPATCH. `retry` holds refused hrefs to fetch even when the marker is unchanged.
 * Without `color` (a calendar picked from the server), the project's colour is taken
 * as the start, so picking a calendar never recolours it.
 */
export type Calendar = {
  projectId: string;
  name: string;
  color?: string;
  state: SyncState;
  retry?: string[];
  identities?: {
    version: 1;
    bindings: { href: string; uid: string; id: string; unresolvedParent?: string }[];
  };
  /** Keep valid alarms available while the next successful sync repairs a partial cache. */
  rebuildAlarms?: boolean;
  /** A device-only projection of DISPLAY triggers. */
  alarms?: { href: string; taskId: string; etag: string; reminders: Reminder[] }[];
};

// Only the relative forms emitted by the DISPLAY decoder. Match domain MAX_BEFORE.
function supported(reminder: Reminder): boolean {
  if (reminder?.kind === "atDue" || reminder?.kind === "atStart") return true;
  return (
    reminder?.kind === "beforeDue" &&
    Number.isInteger(reminder.minutes) &&
    reminder.minutes >= 1 &&
    reminder.minutes <= 30 * 24 * 60
  );
}

/**
 * A pending edit can survive a restart, a title change or an earlier upload in flight.
 * Track each touched trigger. Existing private reminders stay local until edited.
 */
export function reminderEdits(previous: Reminder[] = [], before?: Task, after?: Task): Reminder[] {
  if (!before || !after) return previous;
  const old = before.reminders ?? [];
  const current = after.reminders ?? [];
  const edits = previous.slice();
  for (const value of [...old, ...current]) {
    const matches = (item: Reminder) => sameReminder(item, value);
    if (!supported(value) || edits.some(matches)) continue;
    if (old.some(matches) !== current.some(matches)) edits.push(value);
  }
  return edits;
}

/** Discard invalid alarm cache entries before a bad value
 * can interrupt either a sync run or delivery of unrelated private alarms. */
function checked(calendar: Calendar): Calendar {
  if (calendar.alarms === undefined) return calendar;
  if (!Array.isArray(calendar.alarms)) return { ...calendar, alarms: undefined };
  const valid = calendar.alarms.filter((entry) => {
    if (typeof entry?.href !== "string" || !entry.href) return false;
    const item = calendar.state?.items?.[entry.href];
    return (
      typeof item?.ics === "string" &&
      item.ics &&
      typeof entry.taskId === "string" &&
      entry.taskId &&
      entry.taskId === item.taskId &&
      typeof entry.etag === "string" &&
      entry.etag === item.etag &&
      Array.isArray(entry.reminders) &&
      entry.reminders.length &&
      // Unlike every(), findIndex also visits holes in arrays read from IndexedDB.
      entry.reminders.findIndex((reminder) => !supported(reminder)) === -1
    );
  });
  if (valid.length === calendar.alarms.length) return calendar;
  return { ...calendar, alarms: valid, rebuildAlarms: true };
}

/** Build from the committed resource, including conditional retries, even when no task
 * row changed. Never reuse an entry after removing its source or losing its UID. */
function observed(calendar: Calendar, state: SyncState): Calendar {
  const cached = calendar.rebuildAlarms ? undefined : calendar.alarms;
  if (cached && calendar.state === state) return calendar;
  const previous = new Map(cached?.map((entry) => [entry.href, entry]));
  const alarms: NonNullable<Calendar["alarms"]> = [];
  for (const [href, item] of Object.entries(state.items)) {
    if (!item.taskId || !item.ics) continue;
    const before = calendar.state.items[href];
    const same = cached && before?.taskId === item.taskId && before.ics === item.ics;
    const reminders = same
      ? (previous.get(href)?.reminders ?? [])
      : displayReminders(item.ics, item.taskId);
    if (reminders.length) alarms.push({ href, taskId: item.taskId, etag: item.etag, reminders });
  }
  const next = { ...calendar, state, alarms };
  delete next.rebuildAlarms;
  return next;
}

export type Reservation = { projectId: string; uid: string; id: string };
export type CaldavState = {
  reserved?: { version: 1; entries: Reservation[] };
  moves?: CalendarMove[];
  home?: string;
  calendars: Calendar[];
  ambiguous?: string[];
};

/** What discovery finds: the calendar home set and its task calendars. */
export type Discovery = { home: string; calendars: Collection[] };

/** A calendar picked to sync and the new project it maps to. */
export type Picked = { calendar: Collection; project: Project };

/** Multiget batch size (`docs/sync.md`). */
const BATCH = 100;
// If-Match needs one strong entity tag for this version of the resource.
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;

export function readState(state: unknown): CaldavState {
  const read = state as Partial<CaldavState> | null;
  const calendars = Array.isArray(read?.calendars)
    ? read.calendars.filter((calendar) => typeof calendar?.projectId === "string").map(checked)
    : [];
  const original = read?.calendars;
  const unchanged =
    Array.isArray(original) &&
    original.length === calendars.length &&
    calendars.every((calendar, index) => calendar === original[index]);
  const result: CaldavState = { calendars: unchanged ? original : calendars };
  if (typeof read?.home === "string") result.home = read.home;
  if (Array.isArray(read?.moves)) result.moves = read.moves;
  if (read?.reserved !== undefined) result.reserved = read.reserved;
  if (Array.isArray(read?.ambiguous)) result.ambiguous = read.ambiguous;
  return result;
}

/** The calendars of picked task lists, to add to an account's state. */
export function startCalendars(picked: { calendar: Collection; projectId: string }[]): Calendar[] {
  return picked.map(({ calendar, projectId }) => ({
    projectId,
    name: calendar.name,
    state: newSyncState(canonicalHref(calendar.href)),
  }));
}

/** The starting state for the calendars picked when the account is added. */
export function startState(
  picked: { calendar: Collection; projectId: string }[],
  home: string
): CaldavState {
  return { home, calendars: startCalendars(picked) };
}

/** A new top-level project for each picked calendar, after the existing projects. */
export function calendarProjects(
  calendars: Collection[],
  projects: Project[],
  now: number,
  id: () => string
): Picked[] {
  let order = projects.reduce((max, project) => Math.max(max, project.order + 1), 0);
  return calendars.map((calendar) => ({
    calendar,
    project: createProject({ name: calendar.name, order: order++ }, id(), now),
  }));
}

/** The task calendars of an account that it does not sync yet. */
export function unsynced(found: Collection[], state: unknown): Collection[] {
  const synced = new Set(readState(state).calendars.map((calendar) => calendar.state.href));
  return found.filter((calendar) => !synced.has(canonicalHref(calendar.href)));
}

function zone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

type Client = DavClient<Multistatus>;

function createClient(fetcher: Fetch, url: string, username: string, password: string): Client {
  return new DavClient(fetcher, url, basic(username, password), {
    name: "CalDAV",
    help: CORS_HELP,
    join: joinHref,
    parse: (xml, address) => {
      const result = parseMultistatus(xml);
      // Resolve before dropping origins. Every response may name a principal, home or resource.
      for (const row of result.responses) {
        row.href = canonicalHref(joinHref(address, row.href));
        if (row.principal) row.principal = joinHref(address, row.principal);
        if (row.home) row.home = joinHref(address, row.home);
      }
      return result;
    },
  });
}

/**
 * The calendar home set of the account URL (a canonical href): the URL may be a principal, a
 * home set, or a server root that names the principal.
 */
async function findHome(client: Client, url: string): Promise<string> {
  const start = await client.multistatus("PROPFIND", url, { depth: 0, body: principalBody() });
  const principal = principalHref(start);
  let home = homeHref(start);
  if (principal && !home) {
    home = homeHref(
      await client.multistatus("PROPFIND", principal, { depth: 0, body: homeBody() })
    );
  }
  return canonicalHref(home ?? url);
}

/**
 * Finds the user's task calendars from a URL: the principal, its calendar home set, and the
 * collections there that hold `VTODO`s.
 */
export async function discover(
  url: string,
  username: string,
  password: string,
  fetcher: Fetch = (input, init) => fetch(input, init)
): Promise<Discovery> {
  await loadCaldav();
  const dav = createClient(fetcher, url, username, password);
  const home = await findHome(dav, url);
  const listing = await dav.multistatus("PROPFIND", home, {
    depth: 1,
    body: calendarsBody(),
  });
  const calendars = taskCalendars(listing).map((calendar) => ({
    ...calendar,
    href: canonicalHref(calendar.href),
  }));
  return { home, calendars };
}

function resource(href: string, response: Response, data?: string): DavResponse {
  return {
    href,
    status: response.status,
    etag: response.headers.get("etag") ?? undefined,
    data,
    collection: false,
    calendar: false,
    components: [],
    readOnly: false,
  };
}

/** Keeps the write queued and makes the next pull request a fresh version of this resource. */
function awaitVersion(state: SyncState, href: string, warnings: string[]): SyncState {
  warnings.push(
    "The CalDAV server did not send a usable version for a task. Its change stays queued."
  );
  const item = state.items[href];
  return {
    ...state,
    syncToken: undefined,
    ctag: undefined,
    items: item ? { ...state.items, [href]: { ...item, etag: "" } } : state.items,
  };
}

/**
 * The uploads for one calendar: tasks of its project (`projectId`, `null` when the project
 * left the account), and deletions of tasks it holds that were deleted or moved elsewhere.
 */
function uploads(
  pending: Outgoing[],
  state: SyncState,
  projectId: string | null
): { entry: Outgoing["entry"]; change: DavOutgoing }[] {
  const known = new Set(Object.values(state.items).map((item) => item.taskId));
  return pending.flatMap(({ entry, data }) => {
    const task = data as Task | null;
    if (task && projectId !== null && task.projectId === projectId) {
      return [{ entry, change: { taskId: entry.record, task } }];
    }
    // Deleted, or moved out of the calendar.
    return known.has(entry.record) ? [{ entry, change: { taskId: entry.record } }] : [];
  });
}

/** A task change of a project whose calendar could not be made: it waits for the next run. */
function held(kind: string, data: unknown, waiting: Set<string>): boolean {
  const project = (data as Task | null)?.projectId;
  return kind === "tasks" && project !== undefined && waiting.has(project);
}

type MoveCopy = { body: string; etag: string };

// The outbox version ties a persisted move to one local intent. The random
// destination href is reserved before the first PUT and reused after a crash.
type CalendarMove = {
  localId?: string;
  id: string;
  version: number;
  from: string;
  to: string;
  source: string;
  etag: string;
  destination: string;
  body: string;
  confirmed?: string;
  /** The previous copy may still occupy the reservation after a lost replacement PUT. */
  replacing?: MoveCopy;
};

function filePrefix(calendar: Calendar): string {
  return calendar.state.href.replace(/\/?$/, "/");
}

function moveHref(calendar: Calendar, href: string): boolean {
  const prefix = filePrefix(calendar);
  return (
    href.startsWith(prefix) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.ics$/.test(
      href.slice(prefix.length)
    )
  );
}

function verifiedCalendar(to: Calendar, move: CalendarMove, copy: MoveCopy): Calendar {
  return observed(to, {
    ...to.state,
    items: {
      ...to.state.items,
      [move.destination]: { taskId: move.id, ics: copy.body, etag: copy.etag },
    },
  });
}

function withoutResource(calendar: Calendar, href: string): Calendar {
  const items = { ...calendar.state.items };
  delete items[href];
  return observed(calendar, { ...calendar.state, items });
}

function validRevision(move: CalendarMove) {
  if (
    !Number.isSafeInteger(move.version) ||
    move.version <= 0 ||
    typeof move.body !== "string" ||
    typeof move.etag !== "string" ||
    !STRONG_ETAG.test(move.etag)
  )
    return false;
  if (move.confirmed !== undefined)
    return (
      move.replacing === undefined &&
      typeof move.confirmed === "string" &&
      STRONG_ETAG.test(move.confirmed)
    );
  const old = move.replacing;
  return (
    old === undefined ||
    (typeof old?.body === "string" && typeof old.etag === "string" && STRONG_ETAG.test(old.etag))
  );
}

function checkMove(
  move: CalendarMove,
  entry: Outgoing["entry"],
  from: Calendar,
  to: Calendar,
  mapping: Mapping
) {
  const original = from.state.items[move.source];
  if (
    !validRevision(move) ||
    move.version > entry.version ||
    typeof move.source !== "string" ||
    typeof move.destination !== "string" ||
    !move.source.startsWith(filePrefix(from)) ||
    !/^[^/]+$/.test(move.source.slice(filePrefix(from).length)) ||
    !moveHref(to, move.destination) ||
    (move.replacing && readTask(move.replacing.body, mapping).task.id !== entry.record) ||
    readTask(move.body, mapping).task.id !== entry.record ||
    (original && (original.taskId !== entry.record || original.etag !== move.etag))
  )
    throw new Error("Move changed");
  if (!original && Object.values(from.state.items).some((item) => item.taskId === entry.record))
    throw new Error("Original moved");
  return original;
}

function matchesCopy(move: CalendarMove, copy: MoveCopy) {
  if (
    typeof copy.body !== "string" ||
    typeof copy.etag !== "string" ||
    !STRONG_ETAG.test(copy.etag)
  )
    return false;
  if (sameCalendarCopy(move.body, copy.body))
    return move.confirmed === undefined || move.confirmed === copy.etag;
  const old = move.replacing;
  return (
    !move.confirmed &&
    old?.etag === copy.etag &&
    typeof old.body === "string" &&
    sameCalendarCopy(old.body, copy.body)
  );
}

function reservedCopy(calendar: Calendar, href: string, move: CalendarMove): boolean {
  const item = calendar.state.items[href];
  return (
    move?.to === calendar.projectId &&
    move.destination === href &&
    moveHref(calendar, href) &&
    item.taskId === move.id &&
    matchesCopy(move, { body: item.ics, etag: item.etag })
  );
}

function validIntent(move: CalendarMove, calendars: Calendar[], pending: Outgoing[]): boolean {
  const source = calendars.find((row) => row.projectId === move?.from);
  const item = source?.state.items[move?.source];
  const change = pending.find(
    (row) =>
      row.entry.record === move?.id &&
      (!move.localId || row.entry.id === syncKey(row.entry.account, "tasks", move.localId))
  );
  return (
    !!source &&
    typeof move?.source === "string" &&
    move.from !== move.to &&
    move.source.startsWith(filePrefix(source)) &&
    !!item &&
    item.taskId === move.id &&
    item.etag === move.etag &&
    validRevision(move) &&
    !!change &&
    (change.entry.version > move.version ||
      (change.entry.version === move.version &&
        (change.data as Task | null)?.projectId === move.to))
  );
}

function moveCandidates(
  start: CaldavState,
  calendars: Calendar[],
  pending: Outgoing[],
  projects: Project[],
  ids?: CalendarIds
): Set<string> {
  const moving = new Set<string>();
  for (const move of start.moves ?? []) {
    if (typeof move?.id === "string") moving.add(move.localId ?? move.id);
  }
  const targets = new Map(
    pending.flatMap(({ entry, data }) =>
      data ? [[entry.record, (data as Task).projectId] as const] : []
    )
  );
  const members = new Set(projects.map((project) => project.id));
  for (const calendar of [...start.calendars, ...calendars]) {
    for (const { taskId } of Object.values(calendar.state.items)) {
      const id = ids ? ids.id(calendar.projectId, taskId) : taskId;
      if (!id) continue;
      const target = targets.get(id);
      if (target && target !== calendar.projectId && members.has(target)) moving.add(id);
    }
  }
  return moving;
}

// A UID identifies a resource within a calendar. Until task IDs can represent
// both resources, never infer a move, deletion or conflict winner from a collision.
function duplicateTasks(
  calendars: Calendar[],
  moves: CalendarMove[],
  warnings?: string[],
  guarded?: Set<string>
): Set<string> {
  const owners = new Map<string, Calendar>();
  const duplicates = new Set<string>();
  for (const calendar of calendars) {
    for (const [href, { taskId }] of Object.entries(calendar.state.items)) {
      if (
        !taskId ||
        (guarded && !guarded.has(taskId)) ||
        moves.some((move) => reservedCopy(calendar, href, move))
      )
        continue;
      const other = owners.get(taskId);
      if (other && other !== calendar) {
        duplicates.add(taskId);
        warnings?.push(
          `Tasks in ${other.name} and ${calendar.name} have the same UID. Sync paused for those tasks. Any pending changes stay on this device.`
        );
      } else owners.set(taskId, calendar);
    }
  }
  return duplicates;
}

type ReadCalendar = {
  member?: Project;
  context: PushContext;
  settled: Set<string>;
};

function survivingResources(
  previous: Set<string>,
  calendars: Map<Calendar, Calendar>,
  ready: Map<Calendar, ReadCalendar>
) {
  const survivors = new Map<string, { project: string; href: string; retry: Set<string> }>();
  for (const [mapped, { context, member }] of ready) {
    const calendar = calendars.get(mapped);
    if (!calendar || !member) continue;
    for (const [href, item] of Object.entries(calendar.state.items)) {
      if (previous.has(item.taskId))
        survivors.set(item.taskId, { project: member.id, href, retry: context.retry });
    }
  }
  return survivors;
}

function guardCollisions(
  start: CaldavState,
  calendars: Map<Calendar, Calendar>,
  ready: Map<Calendar, ReadCalendar>,
  pending: Outgoing[],
  warnings: string[],
  ids?: CalendarIds
) {
  const intents = (start.moves ?? []).filter((move) => validIntent(move, start.calendars, pending));
  // A verified, scoped transfer owns only its exact source and reserved copy.
  // A third calendar may independently use the same UID.
  const guarded = ids && new Set(ids.held);
  if (ids && guarded)
    for (const move of start.moves ?? []) {
      const localId = move?.localId ?? move?.id;
      if (
        !intents.includes(move) ||
        ids.owner(localId) !== move.from ||
        ids.uid(localId) !== move.id
      )
        guarded.add(move?.id);
    }
  const blocked = duplicateTasks([...calendars.values()], intents, warnings, guarded);
  const previous = duplicateTasks(start.calendars, intents, undefined, guarded);
  for (const id of ids?.held ?? start.ambiguous ?? []) previous.add(id);
  const ambiguous = new Set(blocked);
  if (!previous.size) return { blocked, ambiguous };

  const targets = new Map(
    pending.map(({ entry, data }) => [entry.record, (data as Task | null)?.projectId])
  );
  // A vanished alias's tombstone must never replace the surviving task. Re-read
  // the survivor in isolation before accepting an edit belonging to its project.
  const survivors = survivingResources(previous, calendars, ready);
  for (const id of previous) {
    if (blocked.has(id)) continue;
    blocked.add(id);
    const survivor = survivors.get(id);
    if (
      targets.has(id) &&
      (!survivor || targets.get(id) !== survivor.project || ids?.held.has(id))
    ) {
      ambiguous.add(id);
      warnings.push(
        "A previously duplicated calendar UID has a pending change. Its target is unclear, so the change stays queued."
      );
    } else if (survivor) survivor.retry.add(survivor.href);
  }
  return { blocked, ambiguous };
}

function applyList(remote: Change, list: Change, blocked: Set<string>): void {
  for (const label of list.labels?.put ?? []) remoteRow(remote, "labels", label.id, label);
  for (const task of list.tasks?.put ?? []) {
    if (!blocked.has(task.id)) remoteRow(remote, "tasks", task.id, task);
  }
  for (const id of list.tasks?.delete ?? []) {
    if (!blocked.has(id)) remoteRow(remote, "tasks", id, null);
  }
}

function holdRefused(
  account: string,
  name: string,
  state: SyncState,
  retry: Set<string>,
  deferred: Set<string>,
  warnings: string[]
): void {
  for (const href of retry) {
    warnings.push(`The server refused access to ${name} (${href}, 403). Sync will retry.`);
    const id = state.items[href]?.taskId;
    if (id) deferred.add(syncKey(account, "tasks", id));
  }
}

// An unreadable replacement must not turn the pending edit into a fresh
// PUT or settle a delete. Carry forward the last readable ETag until repaired.
function holdUnreadable(
  account: string,
  before: SyncState,
  after: SyncState,
  retry: Set<string>,
  deferred: Set<string>
) {
  for (const [href, item] of Object.entries(after.items)) {
    const original = before.items[href];
    if (item.taskId || !original?.taskId) continue;
    after.items[href] = original;
    retry.add(href);
    deferred.add(syncKey(account, "tasks", original.taskId));
  }
}

function listingPlan(state: SyncState, listing: Multistatus, ctag?: string) {
  const path = state.href.replace(/\/+$/, "");
  const matches = listing.responses.filter((row) => row.href.replace(/\/+$/, "") === path);
  const [collection] = matches;
  const ok =
    collection?.status === undefined || (collection.status >= 200 && collection.status < 300);
  if (matches.length !== 1 || !collection?.collection || !ok) {
    throw new SyncError("The calendar listing could not be verified. Sync will retry.", "error");
  }
  return confirmListing(planListing(state, listing, ctag));
}

function confirmListing(pull: Pull) {
  const missing = pull.removed.slice(0, BATCH);
  const partial = missing.length < pull.removed.length;
  return {
    pull: {
      ...pull,
      fetch: partial ? [...missing] : [...missing, ...pull.fetch],
      removed: [],
      ctag: partial ? undefined : pull.ctag,
      syncToken: partial ? undefined : pull.syncToken,
    },
    missing,
    partial,
  };
}

function responsesByHref(fetched: DavResponse[]): Map<string, DavResponse | null> {
  const answers = new Map<string, DavResponse | null>();
  for (const row of fetched) answers.set(row.href, answers.has(row.href) ? null : row);
  return answers;
}

function confirmMissing(hrefs: string[], answers: ReadonlyMap<string, DavResponse | null>): void {
  for (const href of hrefs) {
    const row = answers.get(href);
    if (row?.status !== 404 || row.collection || row.data !== undefined) {
      throw new SyncError(
        "The server did not confirm the missing calendar tasks. Sync will retry.",
        "error"
      );
    }
  }
}

function boundListingRemovals(pull: Pull, answers: ReadonlyMap<string, DavResponse | null>): void {
  let gone = 0;
  pull.fetch = pull.fetch.filter((href) => {
    const row = answers.get(href);
    if (row?.status !== 404 || row.collection || row.data !== undefined) return true;
    gone++;
    return gone <= BATCH;
  });
  if (gone > BATCH) {
    pull.ctag = undefined;
    pull.syncToken = undefined;
  }
}

function includeRetries(pull: Pull, outstanding: Set<string>, retry: Set<string>): void {
  // Retry even if the server still advertises the same marker. Wait for the
  // last page so an explicit removal on a later page wins.
  for (const href of pull.removed) {
    outstanding.delete(href);
    retry.delete(href);
  }
  for (const href of pull.fetch) outstanding.delete(href);
  if (!pull.more) pull.fetch.push(...outstanding);
}

// Leave incomplete, duplicate and transient answers to the strict multiget validator.
// Only an explicit refusal for one requested resource can advance the list marker.
function deferRefusals(
  pull: Pull,
  answers: ReadonlyMap<string, DavResponse | null>,
  retry: Set<string>
): void {
  pull.fetch = pull.fetch.filter((href) => {
    const row = answers.get(href);
    if (
      row?.status === 403 &&
      !row.collection &&
      row.data === undefined &&
      !pull.removed.includes(href)
    ) {
      retry.add(href);
      return false;
    }
    retry.delete(href);
    return true;
  });
}

function uniqueResources(items: Map<string, string>) {
  const seen = new Set<string>();
  for (const uid of items.values()) {
    if (!uid) continue;
    if (seen.has(uid))
      throw new SyncError(
        "Two entries in one calendar have the same UID. Sync will retry.",
        "error"
      );
    seen.add(uid);
  }
}

function updatedCalendar(calendar: Calendar, state: SyncState, retry: Set<string>): Calendar {
  const next = { ...observed(calendar, state) };
  if (retry.size) next.retry = [...retry];
  else delete next.retry;
  return next;
}

function noteListFailure(name: string, error: unknown, warnings: string[]): unknown {
  const status = error instanceof DavHttpError ? error.httpStatus : undefined;
  const connection = error instanceof SyncError && error.help === CORS_HELP;
  const kind = status !== undefined ? "http" : connection ? "connection" : "unexpected";
  log("warn", "web.sync.caldav.list.failed", { kind, status });

  if (status === 404 || status === 410) {
    const reason = `The task list is no longer available on the server (HTTP ${status}).`;
    const action =
      "Use Stop Syncing under Task Lists to keep the project on this device, or restore the list on the server.";
    warnings.push(`Could not sync ${name}. ${reason} ${action}`);
    return new SyncError(`${reason} ${action}`, "error");
  }

  const reason =
    error instanceof DavHttpError || connection
      ? error.message
      : "An unexpected error interrupted the list.";
  warnings.push(`Could not sync ${name}. ${reason} Sync will retry.`);
  return error;
}

type PushContext = {
  mapping: () => Mapping;
  remote: Change;
  labels: Label[];
  tasks: Task[];
  retry: Set<string>;
  done: (taskId: string) => void;
  warnings: string[];
};

export class CaldavAdapter implements Adapter {
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  async run(
    { account, secret, changes, snapshot, now }: RunInput,
    current?: CurrentChange
  ): Promise<RunOutput> {
    if (!secret) throw new SyncError("Enter the app password to sync.", "signedOut");
    await loadCaldav();
    const client = createClient(this.fetcher, account.url, account.username, secret);
    // Sync supplies the live outbox version check and commits follow-up state.
    // Stateless DAV clients can still exchange raw UIDs. Never downgrade a mapped account.
    const saved = readState(account.state);
    const ids =
      current || saved.reserved || saved.calendars.some((c) => c.identities)
        ? new CalendarIds(account, snapshot, changes)
        : undefined;
    if (ids?.reservation)
      return {
        state: ids.reservation,
        followUp: true,
        done: [],
        meta: [],
        remote: {},
        warnings: [],
      };
    const remote: Change = {};
    const done = new Set<string>();
    const warnings: string[] = [];
    let labels = [...snapshot.labels];
    const pending = changes.filter(({ entry }) => entry.kind === "tasks");
    const view = (calendar: Calendar) =>
      ids?.localState(calendar.projectId, calendar.state) ?? calendar.state;
    const wire = (entry: Outgoing["entry"]) =>
      ids ? { ...entry, record: ids.uid(entry.record) } : entry;
    const wirePending = pending.map(({ entry, data }) => ({ entry: wire(entry), data }));
    const uploading = new Set<string>();
    const start = ids?.state ?? saved;
    const { home, created, waiting } = await this.prepare(
      client,
      account,
      start,
      snapshot,
      warnings
    );
    const deferred = new Set<string>();
    const failures: unknown[] = [];
    const lists = [...start.calendars, ...created];
    const calendars = new Map(lists.map((calendar) => [calendar, calendar]));
    const ready = new Map<Calendar, ReadCalendar>();

    const failed = (error: unknown, mapped: Calendar, member?: Project) => {
      if (error instanceof SyncError && error.status !== "error") throw error;
      failures.push(noteListFailure(mapped.name, error, warnings));
      ready.delete(mapped);
      calendars.set(mapped, mapped);
      for (const { entry } of uploads(pending, view(mapped), member?.id ?? null))
        deferred.add(entry.id);
    };

    // Finish every pull before allowing even the first DELETE. A later list may
    // reveal that the apparent move was a different task with the same UID.
    const readCalendar = async (mapped: Calendar) => {
      const member = snapshot.projects.find(
        (row) => row.id === mapped.projectId && row.account === account.id
      );
      try {
        const calendar = member ? await this.patch(client, mapped, member, warnings) : mapped;
        const settled = new Set<string>();
        const touched = wirePending.flatMap(({ entry, data }) =>
          entry.reminderEdits && (data as Task | null)?.projectId === mapped.projectId
            ? [[entry.record, entry.reminderEdits] as const]
            : []
        );
        const edits = touched.length ? Object.fromEntries(touched) : undefined;
        const context: PushContext = {
          mapping: () => ({
            projectId: mapped.projectId,
            zone: zone(),
            labels: context.labels,
            ...(edits && { reminderEdits: edits }),
            now,
          }),
          remote: {},
          labels: [...labels],
          tasks: ids?.localTasks(mapped.projectId) ?? snapshot.tasks,
          retry: new Set(member && calendar.retry),
          done: (id) =>
            settled.add(syncKey(account.id, "tasks", ids?.id(mapped.projectId, id) ?? id)),
          warnings,
        };
        if (member) {
          const state = await this.pull(client, calendar.state, {
            ...context,
            local: context.tasks.filter((task) => task.projectId === mapped.projectId),
            pending: pending
              .filter(({ entry }) => !ids || ids.owner(entry.record) === mapped.projectId)
              .map(({ entry }) => wire(entry).record),
          });
          calendars.set(mapped, { ...calendar, state });
          const held = new Set<string>();
          holdRefused(account.id, calendar.name, state, context.retry, held, warnings);
          holdUnreadable(account.id, calendar.state, state, context.retry, held);
          for (const { entry } of pending)
            if (
              held.has(syncKey(account.id, "tasks", wire(entry).record)) &&
              (!ids || ids.owner(entry.record) === mapped.projectId)
            )
              deferred.add(entry.id);
        }
        labels = context.labels;
        ready.set(mapped, { member, context, settled });
      } catch (error) {
        failed(error, mapped, member);
      }
    };
    for (const mapped of lists) await readCalendar(mapped);
    const { blocked, ambiguous } = guardCollisions(
      start,
      calendars,
      ready,
      wirePending,
      warnings,
      ids
    );
    for (const { entry } of pending) if (blocked.has(wire(entry).record)) deferred.add(entry.id);

    const moving = moveCandidates(
      start,
      [...calendars.values()],
      pending,
      snapshot.projects.filter((p) => p.account === account.id),
      ids
    );
    for (const id of moving) blocked.add(id);
    // A refused initial PUT has a durable UID, but no committed resource to
    // move. Commit a changed reservation before the first write to its new list.
    let followUp = false;
    if (ids && start.reserved) {
      const reserved = new Map(start.reserved.entries.map((row) => [row.id, row]));
      for (const { entry, data } of pending) {
        const row = reserved.get(entry.record);
        const task = data as Task | null;
        if (
          !row ||
          !task ||
          row.projectId === task.projectId ||
          moving.has(row.id) ||
          deferred.has(entry.id)
        )
          continue;
        deferred.add(entry.id);
        try {
          if (
            !ids.id(task.projectId, row.uid) &&
            (await this.vacant(client, row, ids.encode(task), calendars, ready)) &&
            current?.(entry)
          ) {
            ids.moved(row.id, task.projectId);
            followUp = true;
            continue;
          }
        } catch (error) {
          if (error instanceof SyncError && error.status !== "error") throw error;
        }
        warnings.push("A calendar task could not be moved safely. Its change stays queued.");
      }
    }
    const writeCalendar = async (mapped: Calendar, { member, context, settled }: ReadCalendar) => {
      const calendar = calendars.get(mapped);
      if (!calendar) return;
      try {
        const outgoing = uploads(
          pending.filter(
            ({ entry }) =>
              !moving.has(entry.record) &&
              !done.has(entry.id) &&
              !settled.has(entry.id) &&
              !deferred.has(entry.id)
          ),
          view(calendar),
          member?.id ?? null
        );
        for (const { entry } of outgoing) uploading.add(entry.id);
        const state = await this.push(
          client,
          calendar.state,
          outgoing.map(({ change }) =>
            ids
              ? {
                  taskId: ids.uid(change.taskId),
                  task: change.task ? ids.encode(change.task) : undefined,
                }
              : change
          ),
          context
        );
        // The staged calendar already holds the pulled state. Compare alarm
        // sources with the previous committed resources, even without a push.
        if (member)
          calendars.set(
            mapped,
            updatedCalendar({ ...calendar, state: mapped.state }, state, context.retry)
          );
        else calendars.delete(mapped);
        ids?.accept(mapped.projectId, context.remote);
        applyList(remote, context.remote, blocked);
        for (const id of settled) done.add(id);
      } catch (error) {
        failed(error, mapped, member);
      }
    };
    for (const [mapped, list] of ready) await writeCalendar(mapped, list);
    if (failures.length && failures.length === lists.length) throw failures[0];
    // Sections, time entries, project fields other than the name and colour (sent with
    // PROPPATCH above) and records of other kinds have no CalDAV form: they stay on the device.
    // Tasks outside any synced calendar have nothing to upload. A failed upload keeps its entry
    // for the next run, and so do the tasks of a project whose calendar could not be made.
    for (const { entry, data } of changes) {
      if (!uploading.has(entry.id) && !held(entry.kind, data, waiting)) done.add(entry.id);
    }
    const moves: CalendarMove[] = [];
    const advanceMove = async (id: string) => {
      const previous = start.moves?.find((move) => (move?.localId ?? move?.id) === id);
      const change = pending.find(({ entry }) => entry.record === id);
      const key = syncKey(account.id, "tasks", id);
      if (!change || deferred.has(key)) {
        if (previous) moves.push(previous);
        return;
      }
      done.delete(key);
      try {
        const entry = wire(change.entry);
        const data =
          change.data && ids ? (ids.encode(change.data as Task) as Outgoing["data"]) : change.data;
        const source = ids?.owner(id);
        if (
          ids &&
          (!source || (previous && (source !== previous.from || entry.record !== previous.id)))
        )
          throw new Error("Unverified source");
        const move = await this.move(
          client,
          { entry, data },
          previous,
          calendars,
          ready,
          current,
          source
        );
        if (move === "adopted" && previous) ids?.moved(id, previous.to);
        if (!move) {
          if (previous) ids?.moved(id, previous.to);
          done.add(key);
          return;
        }
        if (move !== "replay" && move !== "adopted")
          moves.push(ids ? { ...move, localId: id } : move);
        followUp = true;
      } catch (error) {
        if (error instanceof SyncError && error.status !== "error") throw error;
        if (previous) moves.push(previous);
        warnings.push("A calendar task could not be moved safely. Its change stays queued.");
      }
    };
    for (const id of moving) await advanceMove(id);
    const state = readState({ home, calendars: [...calendars.values()] });
    if (ambiguous.size) state.ambiguous = [...ambiguous];
    if (moves.length) state.moves = moves;
    ids?.finish(state, remote);
    return {
      state,
      followUp,
      remote,
      meta: [],
      done: [...done].filter((id) => !deferred.has(id)),
      warnings,
    };
  }

  // A change token can lag a PUT whose response was lost. Check the exact
  // create href as well as the UID listing in both calendars.
  private async vacant(
    client: Client,
    row: Reservation,
    task: Task,
    calendars: Map<Calendar, Calendar>,
    ready: Map<Calendar, ReadCalendar>
  ): Promise<boolean> {
    const paths = new Set<string>();
    for (const project of [row.projectId, task.projectId]) {
      const mapped = [...calendars.keys()].find((c) => c.projectId === project);
      const calendar = mapped && calendars.get(mapped);
      const list = mapped && ready.get(mapped);
      if (
        !list?.member ||
        !calendar ||
        list.context.retry.size ||
        Object.values(calendar.state.items).some((item) => !item.taskId || item.taskId === row.uid)
      )
        return false;
      const [request] = planPush(
        calendar.state,
        [{ taskId: row.uid, task }],
        list.context.mapping()
      ).requests;
      if (!request?.ifNoneMatch) return false;
      paths.add(request.href);
    }
    if (paths.size !== 2) return false;
    for (const href of paths) if ((await client.send("GET", href)).status !== 404) return false;
    return true;
  }

  private async move(
    client: Client,
    { entry, data }: Outgoing,
    previous: CalendarMove | undefined,
    calendars: Map<Calendar, Calendar>,
    ready: Map<Calendar, ReadCalendar>,
    current: CurrentChange | undefined,
    owner?: string
  ): Promise<CalendarMove | "replay" | "adopted" | undefined> {
    const task = data as Task | null;
    const source = [...calendars.keys()].find((row) =>
      previous
        ? row.projectId === previous.from
        : (!owner || owner === row.projectId) &&
          row.projectId !== task?.projectId &&
          Object.values(row.state.items).some((item) => item.taskId === entry.record)
    );
    const target = [...calendars.keys()].find(
      (row) => row.projectId === (previous?.to ?? task?.projectId)
    );
    const destination = target && ready.get(target);
    if (
      !source ||
      (owner && source.projectId !== owner) ||
      !target ||
      target === source ||
      !ready.get(source)?.member ||
      !destination?.member ||
      !current?.(entry)
    )
      throw new Error("Move unavailable");
    const from = calendars.get(source);
    const to = calendars.get(target);
    if (!from || !to || from.state.href === to.state.href) throw new Error("Missing calendar");
    if (
      Object.entries(to.state.items).some(
        ([href, item]) => item.taskId === entry.record && href !== previous?.destination
      )
    )
      throw new Error("Destination UID in use");
    const mapping = destination.context.mapping();
    if (!previous) {
      if (!task) throw new Error("Task unavailable");
      return this.reserveMove(client, source, target, task, entry.version, mapping);
    }
    const move = previous;
    const original = checkMove(move, entry, from, to, mapping);
    const fresh = () => current(entry);
    if (move.version < entry.version) {
      const next = await this.replan(client, move, { entry, data }, mapping, fresh);
      if (next === "replay") calendars.set(target, withoutResource(to, move.destination));
      else if ("replacement" in next) return next.replacement;
      else {
        calendars.set(source, withoutResource(from, move.source));
        calendars.set(target, verifiedCalendar(to, move, next.completed));
        return "adopted";
      }
      return "replay";
    }
    if (!task || move.to !== task.projectId || writeTask(move.body, task, mapping) !== move.body)
      throw new Error("Task changed");
    // A move owns only its exact reserved destination. Revalidate the server
    // copy after the confirmation commits, then check the current local version
    // immediately before the conditional DELETE.
    const copy = await this.copyMove(client, move, fresh);
    const updated = verifiedCalendar(to, move, copy);
    if (!move.confirmed) {
      // A new sync token may lag the replacement. Do not mistake a cached
      // previous revision for an unrelated duplicate on the next pass.
      if (move.replacing) calendars.set(target, updated);
      return { ...move, replacing: undefined, confirmed: copy.etag };
    }
    const remaining = withoutResource(from, move.source);
    if (!current(entry)) throw new Error("Newer edit");
    await this.retireMove(client, move, !!original);
    calendars.set(source, remaining);
    calendars.set(target, updated);
    return undefined;
  }

  private async retireMove(client: Client, move: CalendarMove, original: boolean): Promise<void> {
    if (original) {
      const response = await client.send("DELETE", move.source, {
        headers: { "if-match": move.etag },
      });
      if (![200, 204, 404].includes(response.status)) throw new Error("Source not deleted");
    } else if ((await client.send("GET", move.source)).status !== 404)
      throw new Error("Unknown source");
  }

  private async reserveMove(
    client: Client,
    source: Calendar,
    target: Calendar,
    task: Task,
    version: number,
    mapping: Mapping
  ): Promise<CalendarMove> {
    const known = Object.entries(source.state.items).find(([, item]) => item.taskId === task.id);
    if (!known || !STRONG_ETAG.test(known[1].etag)) throw new Error("Missing source revision");
    const [href, item] = known;
    // A server can reorder properties on the first PUT. Preserve its actual wire
    // representation, including properties and alarm components Taskies doesn't own.
    const response = await client.send("GET", href);
    if (response.status !== 200 || response.headers.get("etag") !== item.etag)
      throw new Error("Source changed");
    const wire = await response.text();
    if (readTask(wire, mapping).task.id !== task.id) throw new Error("Source UID changed");
    return {
      id: task.id,
      version,
      from: source.projectId,
      to: target.projectId,
      source: href,
      etag: item.etag,
      destination: `${filePrefix(target)}${newId()}.ics`,
      body: writeTask(wire, task, mapping),
    };
  }

  private async readCopy(
    client: Client,
    move: CalendarMove,
    replanning = false
  ): Promise<MoveCopy | undefined> {
    const response = await client.send("GET", move.destination);
    if (response.status === 404 && (replanning || !move.confirmed)) return;
    const copy = { etag: response.headers.get("etag") ?? "", body: await response.text() };
    if (response.status !== 200 || !matchesCopy(move, copy))
      throw new Error("Unverified destination");
    return copy;
  }

  private async copyMove(
    client: Client,
    move: CalendarMove,
    current: () => boolean
  ): Promise<MoveCopy> {
    const copy = await this.readCopy(client, move);
    if (copy && sameCalendarCopy(move.body, copy.body)) return copy;
    if (!current()) throw new Error("Newer edit");
    const written = await client.send("PUT", move.destination, {
      headers: copy ? { "if-match": copy.etag } : { "if-none-match": "*" },
      body: move.body,
      type: "text/calendar; charset=utf-8",
    });
    if (!written.ok) throw new Error("Destination not written");
    const verified = await this.readCopy(client, move);
    if (!verified || !sameCalendarCopy(move.body, verified.body))
      throw new Error("Unverified write");
    return verified;
  }

  // A later change supersedes the saved move. Re-read both endpoints before
  // touching either. Persist a replacement intent before overwriting our copy.
  private async replan(
    client: Client,
    move: CalendarMove,
    { entry, data }: Outgoing,
    mapping: Mapping,
    current: () => boolean
  ): Promise<{ replacement: CalendarMove } | "replay" | { completed: MoveCopy }> {
    const copy = await this.readCopy(client, move, true);
    const response = await client.send("GET", move.source);
    // A lost DELETE response can leave a completed move in the journal.
    // Adopt only the already confirmed revision, then replay the newer edit.
    if (response.status === 404 && copy && move.confirmed === copy.etag && current())
      return { completed: copy };
    if (response.status !== 200 || response.headers.get("etag") !== move.etag)
      throw new Error("Source changed");
    const source = await response.text();
    if (readTask(source, mapping).task.id !== move.id || !current())
      throw new Error("Move changed");
    const task = data as Task | null;
    if (task?.projectId === move.to) {
      return {
        replacement: {
          ...move,
          version: entry.version,
          body: writeTask(source, task, mapping),
          confirmed: undefined,
          replacing: copy,
        },
      };
    }
    // Moved back, retargeted or deleted. Keep the original and let normal
    // sync replay the latest queued change once the reservation is gone.
    if (copy) {
      const removed = await client.send("DELETE", move.destination, {
        headers: { "if-match": copy.etag },
      });
      if (![200, 204, 404].includes(removed.status)) throw new Error("Destination changed");
    }
    return "replay";
  }

  /**
   * Makes a calendar for each project that joined the account without one (made in it, or
   * moved in). `waiting` holds
   * the projects whose calendar could not be made.
   */
  private async prepare(
    client: Client,
    account: RunInput["account"],
    start: CaldavState,
    snapshot: RunInput["snapshot"],
    warnings: string[]
  ): Promise<{ home?: string; created: Calendar[]; waiting: Set<string> }> {
    const home = start.home;
    const mapped = new Set(start.calendars.map((calendar) => calendar.projectId));
    const created: Calendar[] = [];
    const waiting = new Set<string>();
    for (const project of snapshot.projects) {
      if (project.account !== account.id || project.inbox || mapped.has(project.id)) continue;
      if (!home) throw new SyncError("The calendar home is missing. Changes stay queued.", "error");
      const made = await this.create(client, home, project);
      if (typeof made === "string") {
        warnings.push(made);
        waiting.add(project.id);
      } else {
        created.push(made);
      }
    }
    return { home, created, waiting };
  }

  /**
   * Makes the calendar of a project (MKCALENDAR) in the home set. When one already exists at
   * that href (a project that left the account and came back), it is used if it holds tasks.
   * Returns a warning when there is no calendar to sync.
   */
  private async create(client: Client, home: string, project: Project): Promise<Calendar | string> {
    const href = calendarHref(home, project.id);
    const response = await client.send("MKCALENDAR", href, {
      body: mkcalendarBody(project.name, project.color ? colorHex(project.color) : null),
    });
    const text = await response.text();
    const calendar = (): Calendar => ({
      projectId: project.id,
      name: project.name,
      color: project.color,
      state: newSyncState(href),
    });
    if (response.ok) return calendar();
    if (response.status === 405) {
      const existing = await client.multistatus("PROPFIND", href, {
        depth: 0,
        body: calendarsBody(),
      });
      if (taskCalendars(existing).length) return calendar();
    }
    const condition = errorCondition(text);
    log("warn", "web.sync.caldav.mkcalendar.failed", { status: response.status, condition });
    return `The task list for ${project.name} could not be made on the server (${response.status}${condition ? `, ${condition}` : ""}). Its tasks stay on this device until it can.`;
  }

  /**
   * Renames or recolours the calendar of a project (PROPPATCH) when the project's name or
   * colour changed since they were last written. A property the server refuses (a read-only or
   * protected calendar) stays changed on this device only, with a warning; a server error keeps
   * the change for the next run.
   */
  private async patch(
    client: Client,
    calendar: Calendar,
    project: Project,
    warnings: string[]
  ): Promise<Calendar> {
    const synced: Calendar = { ...calendar, name: project.name, color: project.color };
    const rename = project.name !== calendar.name;
    const recolor = calendar.color !== undefined && project.color !== calendar.color;
    if (!rename && !recolor) return synced;
    const response = await client.send("PROPPATCH", calendar.state.href, {
      body: proppatchBody(rename ? project.name : null, recolor ? colorHex(project.color) : null),
    });
    const text = await response.text();
    const refused = response.status === 207 ? refusedProperties(text) : [];
    if (response.ok && !refused.length) return synced;
    log("warn", "web.sync.caldav.proppatch.failed", { status: response.status, refused });
    if (response.status >= 500) {
      warnings.push(
        `The task list for ${project.name} could not be renamed or recoloured on the server (${response.status}). It is tried again at the next sync.`
      );
      return calendar;
    }
    warnings.push(
      `The server kept the old name or colour of the task list for ${project.name} (${refused.length ? refused.join(", ") : response.status}). The change stays on this device.`
    );
    return synced;
  }

  private async pull(
    client: Client,
    start: SyncState,
    context: {
      mapping: () => Mapping;
      local: Task[];
      pending: string[];
      remote: Change;
      labels: Label[];
      done: (taskId: string) => void;
      warnings: string[];
      retry: Set<string>;
    }
  ): Promise<SyncState> {
    let state = start;
    const live = new Map(Object.entries(start.items).map(([href, item]) => [href, item.taskId]));
    uniqueResources(live);
    const check = await client.multistatus("PROPFIND", state.href, {
      depth: 0,
      body: calendarsBody(),
    });
    const info = check.responses[0];
    const stale = isStale(state, info?.ctag, info?.syncToken);
    if (!stale && !context.retry.size) return state;
    const report = info?.syncToken !== undefined || state.syncToken !== undefined;
    const outstanding = new Set(context.retry);
    let pull: Pull;
    let fullReport: Set<string> | undefined;
    do {
      let missing: string[] = [];
      let partial = false;
      let confirm = false;
      if (!stale) {
        pull = { fetch: [], removed: [], more: false };
      } else if (report) {
        const answer = await this.report(client, state);
        state = answer.state;
        pull = planSync(state, answer.multistatus);
        if (state.syncToken === undefined) fullReport ??= new Set();
        if (fullReport) {
          if (pull.more && (!pull.syncToken || pull.syncToken === state.syncToken)) {
            throw new SyncError(
              "The calendar sync token did not advance. Sync will retry.",
              "error"
            );
          }
          for (const row of answer.multistatus.responses) {
            if (!row.collection && row.status !== 404) fullReport.add(row.href);
          }
          if (!pull.more && pull.syncToken) {
            const listed = fullReport;
            ({ pull, missing, partial } = confirmListing({
              ...pull,
              removed: Object.keys(state.items).filter((href) => !listed.has(href)),
            }));
            confirm = true;
          }
        }
      } else {
        const listing = await client.multistatus("PROPFIND", state.href, {
          depth: 1,
          body: etagsBody(),
        });
        ({ pull, missing, partial } = listingPlan(state, listing, info?.ctag));
        confirm = true;
      }
      if (!partial) includeRetries(pull, outstanding, context.retry);
      const fetched: DavResponse[] = [];
      for (const batch of chunks(pull.fetch, BATCH)) {
        const answer = await client.multistatus("REPORT", state.href, {
          depth: 1,
          body: multigetBody(batch),
        });
        fetched.push(...answer.responses);
      }
      const answers = responsesByHref(fetched);
      confirmMissing(missing, answers);
      if (confirm) boundListingRemovals(pull, answers);
      if (report && confirm && !pull.syncToken) {
        state = { ...state, syncToken: undefined };
      }
      deferRefusals(pull, answers, context.retry);
      const pulled = mergePull(
        state,
        pull,
        fetched,
        context.local,
        context.pending,
        context.mapping()
      );
      // The planner folds href changes into a single UID. Keep track of
      // both endpoints until the final page supplies any removal.
      for (const href of [...pull.removed, ...missing]) live.delete(href);
      for (const row of fetched) {
        const item = pulled.state.items[row.href];
        if (item) live.set(row.href, item.taskId);
        else if (row.data && pull.fetch.includes(row.href))
          live.set(row.href, readTask(row.data, context.mapping()).task.id);
      }
      for (const task of pulled.tasks) remoteRow(context.remote, "tasks", task.id, task);
      for (const id of pulled.deleted) remoteRow(context.remote, "tasks", id, null);
      for (const label of pulled.labels) {
        remoteRow(context.remote, "labels", label.id, label);
        context.labels.push(label);
      }
      for (const id of pulled.dropped) context.done(id);
      for (const error of pulled.errors) {
        log("warn", "web.sync.caldav.item.unreadable", { href: error.href, error: error.message });
        context.warnings.push(`A calendar entry could not be read: ${error.message}.`);
      }
      state = pulled.state;
    } while (pull.more);
    uniqueResources(live);
    return state;
  }

  /** A `sync-collection` report; an expired token is dropped and the report sent again. */
  private async report(
    client: Client,
    state: SyncState
  ): Promise<{ state: SyncState; multistatus: Multistatus }> {
    const response = await client.send("REPORT", state.href, {
      depth: 0,
      body: syncBody(state.syncToken),
    });
    const text = await response.text();
    if ((response.status === 403 || response.status === 409) && isTokenInvalid(text)) {
      const fresh = { ...state, syncToken: undefined };
      const multistatus = await client.multistatus("REPORT", state.href, {
        depth: 0,
        body: syncBody(null),
      });
      return { state: fresh, multistatus };
    }
    if (response.status !== 207) {
      throw new DavHttpError("CalDAV", "REPORT", response.status);
    }
    return { state, multistatus: client.parse(state.href, text) };
  }

  private async push(
    client: Client,
    start: SyncState,
    outgoing: DavOutgoing[],
    context: PushContext
  ): Promise<SyncState> {
    let state = start;
    if (!outgoing.length) return state;
    const plan = planPush(state, outgoing, context.mapping());
    for (const id of plan.unchanged) context.done(id);
    for (const request of plan.requests.filter(({ href }) => !context.retry.has(href))) {
      const response = await this.upload(client, request);
      if (!response) {
        state = awaitVersion(state, request.href, context.warnings);
      } else if (response.ok || (request.method === "DELETE" && response.status === 404)) {
        state = confirmPush(state, request, response.headers.get("etag"));
        context.done(request.taskId);
      } else if (response.status === 412 || (response.status === 404 && request.ifMatch)) {
        state = await this.conflict(client, state, request, context);
      } else {
        context.warnings.push(`A task could not be uploaded (${response.status}).`);
      }
    }
    return state;
  }

  /** The server copy changed since the last sync: fetch it and let the later change win. */
  private async conflict(
    client: Client,
    start: SyncState,
    request: DavRequest,
    context: PushContext
  ): Promise<SyncState> {
    const current = await client.send("GET", request.href);
    const body = resource(request.href, current, current.ok ? await current.text() : undefined);
    const local = context.tasks.find((task) => task.id === request.taskId) ?? null;
    const resolved = resolveConflict(
      start,
      request,
      body,
      request.method === "DELETE" ? null : local,
      context.mapping()
    );
    let state = resolved.state;
    if (resolved.retry) {
      const again = await this.upload(client, resolved.retry);
      if (!again) return awaitVersion(state, resolved.retry.href, context.warnings);
      if (!again.ok) {
        context.warnings.push(`A task could not be uploaded (${again.status}).`);
        return state;
      }
      state = confirmPush(state, resolved.retry, again.headers.get("etag"));
    } else {
      if (resolved.task) remoteRow(context.remote, "tasks", resolved.task.id, resolved.task);
      for (const label of resolved.labels) {
        remoteRow(context.remote, "labels", label.id, label);
        context.labels.push(label);
      }
    }
    context.done(request.taskId);
    return state;
  }

  private async upload(client: Client, request: DavRequest): Promise<Response | undefined> {
    if (!request.ifNoneMatch && !STRONG_ETAG.test(request.ifMatch ?? "")) return undefined;
    const headers: Record<string, string> = {};
    if (request.ifMatch) headers["if-match"] = request.ifMatch;
    if (request.ifNoneMatch) headers["if-none-match"] = "*";
    return client.send(request.method, request.href, {
      body: request.body,
      type: "text/calendar; charset=utf-8",
      headers,
    });
  }
}
