// Typed entry point to EteSync sync (the Etebase protocol) compiled to WebAssembly
// (`docs/sync.md`, "EteSync"). A module of its own, loaded only for EteSync accounts. Call
// `loadEtesync()` before any other function; every function after that is synchronous, and the
// caller does the HTTP. Keys are Base64 strings; request and response bodies are MessagePack
// bytes. `mainKey` runs Argon2id with 256 MiB: call it in a worker.

import type { EtesyncItem } from "#generated/EtesyncItem";
import type { EtesyncItems } from "#generated/EtesyncItems";
import type { EtesyncList } from "#generated/EtesyncList";
import type { EtesyncLists } from "#generated/EtesyncLists";
import init, * as wasm from "#pkg/taskies_etesync_wasm.js";

export type { EtesyncItem, EtesyncItems, EtesyncList, EtesyncLists };

/** What `loadEtesync` accepts: nothing in the browser, or the module's bytes in tests. */
export type EtesyncSource = Parameters<typeof init>[0];

/** What `login_challenge/` answers: the challenge to sign and the account salt (Base64). */
export type Challenge = { challenge: string; salt: string; version: number };

/** A signed-in account: the token and the account key (Base64). */
export type Session = { token: string; username: string; accountKey: string };

/** An error body of the server. */
export type Refusal = { code: string; detail: string };

/** A body to send, and the uid and new revision of what it writes. */
export type Upload = { uid: string; etag: string; body: Uint8Array };

/** The code a login challenge answers for a user the server knows but has not set up. */
export const NOT_INIT = "user_not_init";

let loading: Promise<unknown> | undefined;

export function loadEtesync(source?: EtesyncSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

export function challengeBody(username: string): Uint8Array {
  return wasm.challengeBody(username);
}

export function readChallenge(body: Uint8Array): Challenge {
  return wasm.readChallenge(body) as Challenge;
}

/** The main key from the password and the account salt (Argon2id, 256 MiB). */
export function mainKey(salt: string, password: string): string {
  return wasm.mainKey(salt, password);
}

/** A new random account salt for a signup. */
export function newSalt(): string {
  return wasm.newSalt();
}

/** The signed body of `login/`; `host` is the server's host name. */
export function loginBody(
  mainKey: string,
  username: string,
  challenge: string,
  host: string
): Uint8Array {
  return wasm.loginBody(mainKey, username, challenge, host);
}

/** Reads the answer of `login/` or `signup/`; throws when the main key does not open it. */
export function readLogin(mainKey: string, body: Uint8Array): Session {
  return wasm.readLogin(mainKey, body) as Session;
}

export function signupBody(
  mainKey: string,
  username: string,
  email: string,
  salt: string
): Uint8Array {
  return wasm.signupBody(mainKey, username, email, salt);
}

export function readRefusal(body: Uint8Array): Refusal | undefined {
  return wasm.readRefusal(body) as Refusal | undefined;
}

/** The body of `collection/list_multi/` for task lists. */
export function listBody(accountKey: string): Uint8Array {
  return wasm.listBody(accountKey);
}

export function readLists(accountKey: string, body: Uint8Array): EtesyncLists {
  return wasm.readLists(accountKey, body) as EtesyncLists;
}

/** The body of `collection/` making a task list, and its sealed key. */
export function createList(
  accountKey: string,
  name: string,
  color: string | undefined,
  mtime: number
): Upload & { key: string } {
  return wasm.createList(accountKey, name, color, mtime) as Upload & { key: string };
}

/** The body of `collection/<uid>/item/transaction/` renaming or recolouring a list. */
export function updateList(
  accountKey: string,
  key: string,
  sealedItem: string,
  name: string,
  color: string | undefined,
  mtime: number,
  recolor: boolean
): Upload {
  return wasm.updateList(accountKey, key, sealedItem, name, color, mtime, recolor) as Upload;
}

export function readItems(accountKey: string, listKey: string, body: Uint8Array): EtesyncItems {
  return wasm.readItems(accountKey, listKey, body) as EtesyncItems;
}

export function readItem(accountKey: string, listKey: string, body: Uint8Array): EtesyncItem {
  return wasm.readItem(accountKey, listKey, body) as EtesyncItem;
}

/** One task write: no `uid` makes a new item, no `content` deletes it. */
export type ItemWrite = {
  uid?: string;
  etag?: string;
  content?: string;
  /** The task's iCalendar `UID`. */
  name: string;
  mtime: number;
};

/** The body of `collection/<uid>/item/transaction/` writing one task. */
export function itemBody(accountKey: string, listKey: string, write: ItemWrite): Upload {
  return wasm.itemBody(
    accountKey,
    listKey,
    write.uid,
    write.etag,
    write.content,
    write.name,
    write.mtime
  ) as Upload;
}
