// Typed entry point to CalDAV sync compiled to WebAssembly (`docs/sync.md`, "CalDAV"). It is a
// module of its own, separate from the domain in `index.ts`: the iCalendar and XML code and the
// time zone database are only needed for calendar integrations. Call `loadCaldav()` before any other
// function; every function after that is synchronous and pure, and the caller does the HTTP.

import type { Collection } from "#generated/Collection";
import type { DavRequest } from "#generated/DavRequest";
import type { DavResponse } from "#generated/DavResponse";
import type { ItemError } from "#generated/ItemError";
import type { Mapping } from "#generated/Mapping";
import type { Method } from "#generated/Method";
import type { Multistatus } from "#generated/Multistatus";
import type { Outgoing } from "#generated/Outgoing";
import type { Pull } from "#generated/Pull";
import type { Pulled } from "#generated/Pulled";
import type { Push } from "#generated/Push";
import type { Reminder } from "#generated/Reminder";
import type { Remote } from "#generated/Remote";
import type { Resolved } from "#generated/Resolved";
import type { SyncItem } from "#generated/SyncItem";
import type { SyncState } from "#generated/SyncState";
import type { Task } from "#generated/Task";
import init, * as wasm from "#pkg/taskies_caldav_wasm.js";

export type {
  Collection,
  DavRequest,
  DavResponse,
  ItemError,
  Mapping,
  Method,
  Multistatus,
  Outgoing,
  Pull,
  Pulled,
  Push,
  Remote,
  Resolved,
  SyncItem,
  SyncState,
};

/** What `loadCaldav` accepts: nothing in the browser, or the module's bytes in tests. */
export type CaldavSource = Parameters<typeof init>[0];

let loading: Promise<unknown> | undefined;

export function loadCaldav(source?: CaldavSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

/** Drops keys whose value is `undefined`; the bindings treat a present `undefined` as a value. */
function defined<T extends object>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
}

// Mapping between tasks and VTODOs.

export function readPriority(value: number): number {
  return wasm.readPriority(value);
}

export function writePriority(priority: number): number | undefined {
  return wasm.writePriority(priority);
}

/** DISPLAY alarms on one known resource, separate from private reminders. */
export function displayReminders(ics: string, taskId: string): Reminder[] {
  return wasm.displayReminders(ics, taskId);
}

/**
 * Reads the task of a calendar object. `local` is the device's copy, whose device-only fields
 * (section, reminders, estimate) it keeps. Throws a message when the data holds no task.
 */
export function readTask(ics: string, mapping: Mapping, local?: Task | null): Remote {
  return wasm.readTask(ics, defined(mapping), local ?? null);
}

/**
 * Merges a task into the calendar object it came from (`ics`), or makes a new one. Returns
 * `ics` unchanged, byte for byte, when no Taskies field differs.
 */
export function writeTask(ics: string | null, task: Task, mapping: Mapping): string {
  return wasm.writeTask(ics ?? undefined, task, defined(mapping));
}

// WebDAV request bodies; send them as `application/xml; charset=utf-8`.

/** `PROPFIND`, `Depth: 0`, on the account URL. */
export function principalBody(): string {
  return wasm.principalBody();
}

/** `PROPFIND`, `Depth: 0`, on the principal. */
export function homeBody(): string {
  return wasm.homeBody();
}

/** `PROPFIND`, `Depth: 1` on the home set (every calendar) or `Depth: 0` on one calendar. */
export function calendarsBody(): string {
  return wasm.calendarsBody();
}

/** `PROPFIND`, `Depth: 1`, on a calendar without `sync-collection` support. */
export function etagsBody(): string {
  return wasm.etagsBody();
}

/** `REPORT`, `Depth: 0`, on a calendar: changes since `token`, or everything without one. */
export function syncBody(token?: string | null): string {
  return wasm.syncBody(token ?? undefined);
}

/** `REPORT`, `Depth: 1`, on a calendar: the data of these resources (send at most ~100). */
export function multigetBody(hrefs: string[]): string {
  return wasm.multigetBody(hrefs);
}

/**
 * `MKCALENDAR` at `calendarHref(home, projectId)`: a task calendar (`VTODO` only) with this
 * name and colour (`#RRGGBB`; anything else is left out).
 */
export function mkcalendarBody(name: string, color?: string | null): string {
  return wasm.mkcalendarBody(name, color ?? undefined);
}

/**
 * `PROPPATCH` on a calendar: sets its name and colour (`#RRGGBB`; anything else is left out),
 * each only when given.
 */
export function proppatchBody(name?: string | null, color?: string | null): string {
  return wasm.proppatchBody(name ?? undefined, color ?? undefined);
}

/**
 * The properties (`displayname`, `calendar-color`) a `PROPPATCH` answer did not set; empty when
 * all were set.
 */
export function refusedProperties(body: string): string[] {
  return wasm.refusedProperties(body);
}

/** The href of a new calendar for a project: one segment under the calendar home set. */
export function calendarHref(home: string, projectId: string): string {
  return wasm.calendarHref(home, projectId);
}

// WebDAV responses.

/** Reads a `207 Multi-Status` body. Throws a message when it is not one. */
export function parseMultistatus(xml: string): Multistatus {
  return wasm.parseMultistatus(xml);
}

export function principalHref(multistatus: Multistatus): string | undefined {
  return wasm.principalHref(multistatus);
}

export function homeHref(multistatus: Multistatus): string | undefined {
  return wasm.homeHref(multistatus);
}

/** The calendars that hold tasks (`VTODO`). */
export function taskCalendars(multistatus: Multistatus): Collection[] {
  return wasm.taskCalendars(multistatus);
}

/** True when a 403 or 409 body to `sync-collection` says the token expired. */
export function isTokenInvalid(body: string): boolean {
  return wasm.isTokenInvalid(body);
}

/** The condition a WebDAV error body names (`resource-must-be-null`), if any. */
export function errorCondition(body: string): string | undefined {
  return wasm.errorCondition(body);
}

/** One form per resource path, so hrefs from different answers compare. */
export function canonicalHref(href: string): string {
  return wasm.canonicalHref(href);
}

/** The URL of `href` relative to `base`, the URL the answer came from. */
export function joinHref(base: string, href: string): string {
  return wasm.joinHref(base, href);
}

// Sync plans for one calendar.

export function newSyncState(href: string): SyncState {
  return wasm.newSyncState(href);
}

/** True when the calendar may have changed since the last sync. */
export function isStale(
  state: SyncState,
  ctag?: string | null,
  syncToken?: string | null
): boolean {
  return wasm.isStale(state, ctag ?? undefined, syncToken ?? undefined);
}

/** A pull from a `Depth: 1` ETag listing (servers without `sync-collection`). */
export function planListing(state: SyncState, listing: Multistatus, ctag?: string | null): Pull {
  return wasm.planListing(state, listing, ctag ?? undefined);
}

/** A pull from a `sync-collection` report. */
export function planSync(state: SyncState, report: Multistatus): Pull {
  return wasm.planSync(state, report);
}

/**
 * Merges fetched resources into the device. `local` holds the device's tasks, `pending` the
 * task ids with outbox entries. Throws when a requested resource was not received or confirmed gone.
 */
export function mergePull(
  state: SyncState,
  pull: Pull,
  fetched: DavResponse[],
  local: Task[],
  pending: string[],
  mapping: Mapping
): Pulled {
  return wasm.mergePull(state, pull, fetched, local, pending, defined(mapping));
}

/** The uploads for local changes of this calendar's tasks. */
export function planPush(state: SyncState, changes: Outgoing[], mapping: Mapping): Push {
  return wasm.planPush(state, changes.map(defined), defined(mapping));
}

/** Records a successful upload with its `ETag` response header. */
export function confirmPush(
  state: SyncState,
  request: DavRequest,
  etag?: string | null
): SyncState {
  return wasm.confirmPush(state, defined(request), etag ?? undefined);
}

/**
 * Settles a `412` (or a `404` on an `If-Match` upload): `current` is the resource fetched
 * again (none only when absence was confirmed), `local` the device's task (none for a deletion).
 * An unreadable or unavailable copy leaves the change queued.
 */
export function resolveConflict(
  state: SyncState,
  request: DavRequest,
  current: DavResponse | null,
  local: Task | null,
  mapping: Mapping
): Resolved {
  return wasm.resolveConflict(state, defined(request), current, local, defined(mapping));
}
