// Permissions and conversations belong to one configured provider on one account.
import type { Account } from "@taskies/wasm";
import type { ProviderConfig } from "@web/assistant/types";
import { INBOX, type Snapshot } from "@web/store/types";
import { encrypted } from "@web/sync/taskies";

const PREFIX = "taskies.assistant.";
const LAST = `${PREFIX}approved`;
const GRANTS = `${PREFIX}access.`;
const CHAT = `${PREFIX}chat.`;
export const LOCAL = "local";
export const DEVICE_INBOX = "inbox";

export function providerKey(account: Account, config: ProviderConfig): string {
  return JSON.stringify([account.id, account.url, config.kind, config.name, config.model]);
}

export function accountGrant(account: Account): string {
  const sealed =
    account.kind === "etesync" || (account.kind === "taskies" && encrypted(account.state));
  return JSON.stringify([account.id, account.url, sealed]);
}

export function allowedByDefault(source: Account, account: Account): boolean {
  return account.id === source.id && account.kind === "taskies" && !encrypted(account.state);
}

export function grants(key: string, storage: Storage = globalThis.localStorage): Set<string> {
  try {
    const saved: unknown = JSON.parse(storage.getItem(GRANTS + key) ?? "[]");
    if (Array.isArray(saved)) return new Set(saved.filter((item) => typeof item === "string"));
  } catch {
    // Invalid settings grant nothing.
  }
  return new Set();
}

export function setGrants(
  key: string,
  values: Set<string>,
  storage: Storage = globalThis.localStorage
): void {
  if (values.size) storage.setItem(GRANTS + key, JSON.stringify([...values]));
  else storage.removeItem(GRANTS + key);
  storage.removeItem(CHAT + key);
  storage.removeItem(LAST);
}

export function approved(key: string): boolean {
  return localStorage.getItem(LAST) === key;
}

export function approve(key: string): void {
  localStorage.setItem(LAST, key);
}

/** Includes conversations from another provider that was granted access to this account. */
export function forgetAssistant(
  id: string,
  storage: Storage | undefined = globalThis.localStorage
): void {
  if (!storage) return;
  storage.removeItem(`${PREFIX}chat`); // Older versions kept one unscoped conversation.
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) keys.push(storage.key(i) ?? "");
  for (const item of keys) {
    if (!item.startsWith(CHAT) && !item.startsWith(GRANTS)) continue;
    const key = item.slice(item.startsWith(CHAT) ? CHAT.length : GRANTS.length);
    const values = grants(key, storage);
    const owns = key.startsWith(`[${JSON.stringify(id)},`);
    const reduced = new Set(
      [...values].filter((value) => !value.startsWith(`[${JSON.stringify(id)},`))
    );
    if (owns) {
      storage.removeItem(CHAT + key);
      storage.removeItem(GRANTS + key);
    } else if (values.size !== reduced.size) setGrants(key, reduced, storage);
  }
  storage.removeItem(LAST);
}

export type Scope = {
  source: Account;
  accounts: Account[];
  allowed: Set<string>;
  hidden: Set<string>;
};

export function visible(snapshot: Snapshot, scope: Scope): Snapshot {
  const { allowed, hidden, accounts, source } = scope;
  const owners = new Set(
    accounts
      .filter((account) => allowedByDefault(source, account) || allowed.has(accountGrant(account)))
      .map((account) => account.id)
  );
  const projects = snapshot.projects.filter((project) => {
    if (hidden.has(project.id)) return false;
    if (project.id === INBOX || project.inbox) return allowed.has(DEVICE_INBOX);
    return project.account ? owners.has(project.account) : allowed.has(LOCAL);
  });
  const lists = new Set(projects.map((project) => project.id));
  const tasks = snapshot.tasks.filter((task) => lists.has(task.projectId));
  const ids = new Set(tasks.map((task) => task.id));
  const home = snapshot.settings[0]?.homeAccount;
  const globals = home ? owners.has(home) : allowed.has(LOCAL);
  return {
    projects,
    tasks,
    sections: snapshot.sections.filter((section) => lists.has(section.projectId)),
    attachments: snapshot.attachments.filter((file) => ids.has(file.taskId)),
    timeEntries: snapshot.timeEntries.filter((entry) => ids.has(entry.taskId)),
    labels: globals ? snapshot.labels : [],
    filters: globals && lists.size === snapshot.projects.length ? snapshot.filters : [],
    views: [],
    settings: [],
  };
}

export function conversationKey(key: string): string {
  return CHAT + key;
}

/** Invalidate prior messages whenever a device changes which sources the provider can see. */
export function scopeVersion(scope: Scope): string {
  return JSON.stringify([
    scope.source.id,
    scope.accounts
      .filter(
        (account) => account.id === scope.source.id || scope.allowed.has(accountGrant(account))
      )
      .map(accountGrant)
      .sort(),
    [...scope.hidden].sort(),
    [...scope.allowed].sort(),
  ]);
}
