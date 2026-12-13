// Typed entry point to WebDAV folder sync compiled to WebAssembly (`docs/sync.md`, "WebDAV"). A
// module of its own, loaded only for WebDAV accounts. Call `loadWebdav()` before any other
// function; every function after that is synchronous and pure, and the caller does the HTTP.

import type { Multistatus } from "#generated/Multistatus";
import type { RecordKind } from "#generated/RecordKind";
import type { WebdavFetched } from "#generated/WebdavFetched";
import type { WebdavItem } from "#generated/WebdavItem";
import type { WebdavKey } from "#generated/WebdavKey";
import type { WebdavMethod } from "#generated/WebdavMethod";
import type { WebdavOutgoing } from "#generated/WebdavOutgoing";
import type { WebdavPending } from "#generated/WebdavPending";
import type { WebdavPull } from "#generated/WebdavPull";
import type { WebdavPulled } from "#generated/WebdavPulled";
import type { WebdavPush } from "#generated/WebdavPush";
import type { WebdavRecord } from "#generated/WebdavRecord";
import type { WebdavRequest } from "#generated/WebdavRequest";
import type { WebdavResolved } from "#generated/WebdavResolved";
import type { WebdavState } from "#generated/WebdavState";
import init, * as wasm from "#pkg/taskies_webdav_wasm.js";

export type {
  Multistatus,
  RecordKind,
  WebdavFetched,
  WebdavItem,
  WebdavKey,
  WebdavMethod,
  WebdavOutgoing,
  WebdavPending,
  WebdavPull,
  WebdavPulled,
  WebdavPush,
  WebdavRecord,
  WebdavRequest,
  WebdavResolved,
  WebdavState,
};

/** What `loadWebdav` accepts: nothing in the browser, or the module's bytes in tests. */
export type WebdavSource = Parameters<typeof init>[0];

let loading: Promise<unknown> | undefined;

export function loadWebdav(source?: WebdavSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

/** The record kinds, in the order their folders are listed. */
export function recordKinds(): RecordKind[] {
  return wasm.recordKinds() as RecordKind[];
}

// Where things live in the account folder (canonical hrefs; folders end with `/`).

/** The folders to make (`MKCOL`) before the first sync, parents first. */
export function folderHrefs(url: string): string[] {
  return wasm.folderHrefs(url);
}

export function rootHref(url: string): string {
  return wasm.rootHref(url);
}

/** The folder of one kind's record files. */
export function folderHref(url: string, kind: RecordKind): string {
  return wasm.folderHref(url, kind);
}

/** The file of an attachment's bytes. */
export function blobHref(url: string, id: string): string {
  return wasm.blobHref(url, id);
}

// WebDAV bodies and answers.

/** `PROPFIND`, `Depth: 1`, on a folder: the ETag of every file. */
export function etagsBody(): string {
  return wasm.etagsBody();
}

/** Reads a `207 Multi-Status` body. Throws a message when it is not one. */
export function parseMultistatus(xml: string): Multistatus {
  return wasm.parseMultistatus(xml);
}

/** The URL of `href` relative to `base`, the URL the answer came from. */
export function joinHref(base: string, href: string): string {
  return wasm.joinHref(base, href);
}

/** One form per resource path, so hrefs from different answers compare. */
export function canonicalHref(href: string): string {
  return wasm.canonicalHref(href);
}

// Sync plans.

/** What to fetch and what is gone, from the `Depth: 1` listing of one kind's folder. */
export function planFolder(
  state: WebdavState,
  url: string,
  kind: RecordKind,
  listing: Multistatus
): WebdavPull {
  return wasm.planFolder(state, url, kind, listing);
}

/** Merges the fetched files and removed hrefs of every folder into the device. */
export function mergeFiles(
  state: WebdavState,
  fetched: WebdavFetched[],
  removed: string[],
  pending: WebdavPending[]
): WebdavPulled {
  return wasm.mergeFiles(state, fetched, removed, pending);
}

/** The uploads for local changes. */
export function planUploads(
  state: WebdavState,
  url: string,
  changes: WebdavOutgoing[]
): WebdavPush {
  return wasm.planUploads(state, url, changes);
}

/** Records a successful request with the `ETag` response header. */
export function confirmUpload(
  state: WebdavState,
  request: WebdavRequest,
  etag?: string | null
): WebdavState {
  return wasm.confirmUpload(state, request, etag ?? undefined);
}

/** Settles a `412`: the later change wins, the server's copy on a tie. */
export function resolveUpload(
  state: WebdavState,
  request: WebdavRequest,
  current: WebdavFetched | null,
  local: WebdavOutgoing
): WebdavResolved {
  return wasm.resolveUpload(state, request, current, local);
}
