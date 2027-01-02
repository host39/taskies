// Lists shared between Taskies accounts (`docs/sync.md`, "Shared Lists"): what this device's
// accounts may do in them, and the server's client for who is in them.

import {
  apiRoutes,
  errorResponseSchema,
  foundPersonSchema,
  type InviteMemberRequest,
  invitedMemberSchema,
  type ListRole,
  listInvitationSchema,
  listMemberSchema,
  listResponseSchema,
  type MemberRoleRequest,
  removedMemberSchema,
} from "@taskies/contracts";
import type { Account, Project } from "@taskies/wasm";
import { listGroup, loadCrypto } from "@taskies/wasm/crypto";
import { type Change, INBOX, type Kind, type Rows, type Snapshot } from "@web/store/types";
import { baseUrl } from "@web/sync/auth";
import { accountRequest, responseData } from "@web/sync/request";
import { readState } from "@web/sync/taskies";
import type { Fetch } from "@web/sync/types";
import { parsed, VaultFailure } from "@web/sync/vault";
import type { z } from "zod";

export type { ListRole };

/** The server's words for the same refusals. */
const READ_ONLY = "You can only view this list.";
const OWNER_ONLY = "Only the owner can change a shared list.";

/** The shared project's membership, as the account most recently synced it. */
export function projectShare(accounts: Account[], project: Project | undefined) {
  const account = accounts.find((item) => item.id === project?.account);
  if (!project || account?.kind !== "taskies") return undefined;
  return readState(account.state).shares?.[project.id];
}

/** What the project's account may do in it; `undefined` while it is not shared. */
export function projectRole(
  accounts: Account[],
  project: Project | undefined
): ListRole | undefined {
  return projectShare(accounts, project)?.role;
}

/** Project IDs for lists somebody else shares with these accounts. */
export function joinedProjects(accounts: Account[]): string[] {
  return accounts.flatMap((account) =>
    account.kind === "taskies"
      ? Object.entries(readState(account.state).shares ?? {})
          .filter(([, share]) => isJoined(share.role))
          .map(([id]) => id)
      : []
  );
}

export async function listGroupId(account: Account, list: string): Promise<string | undefined> {
  if (list === INBOX) return undefined;
  const { sharing, joined, shares } = readState(account.state);
  if (isJoined(shares?.[list]?.role)) return joined?.[list];
  const identity = sharing?.snapshot;
  if (identity?.account !== account.id || identity.url !== account.url) return undefined;
  await loadCrypto();
  return listGroup(identity.user, list);
}

/** Whether someone else owns the project. */
export function isJoined(role: ListRole | undefined): boolean {
  return role === "editor" || role === "viewer";
}

export type Refusal = { kind: Kind; id: string; message: string };

type Listed = { id: string; projectId?: string; parentId?: string | null };

/** The rows of a local change that a role does not allow. */
export function refusals(accounts: Account[], before: Snapshot, change: Change): Refusal[] {
  const roles = new Map<string, ListRole>();
  for (const project of before.projects) {
    const role = projectRole(accounts, project);
    if (role && isJoined(role)) roles.set(project.id, role);
  }
  if (!roles.size) return [];
  const refused: Refusal[] = [];
  const each = (kind: Kind, refusal: (rows: Listed[]) => string | undefined) => {
    const rows = change[kind] as Rows<Listed> | undefined;
    if (!rows) return;
    const current = new Map((before[kind] as Listed[]).map((row) => [row.id, row]));
    const check = (id: string, next?: Listed) => {
      const message = refusal([current.get(id), next].filter((row) => row !== undefined));
      if (message) refused.push({ kind, id, message });
    };
    for (const row of rows.put ?? []) check(row.id, row);
    for (const id of rows.delete ?? []) check(id);
  };
  each("projects", (rows) =>
    rows.some((row) => roles.has(row.id) || roles.has(row.parentId ?? "")) ? OWNER_ONLY : undefined
  );
  for (const kind of ["sections", "tasks"] as const) {
    each(kind, (rows) =>
      rows.some((row) => roles.get(row.projectId ?? "") === "viewer") ? READ_ONLY : undefined
    );
  }
  return refused;
}

/** The change without the refused rows. */
export function without(change: Change, refused: Refusal[]): Change {
  const result: Change = { ...change };
  for (const kind of new Set(refused.map((row) => row.kind))) {
    const ids = new Set(refused.filter((row) => row.kind === kind).map((row) => row.id));
    const rows = change[kind] as Rows<{ id: string }>;
    (result[kind] as Rows<{ id: string }>) = {
      put: rows.put?.filter((row) => !ids.has(row.id)),
      delete: rows.delete?.filter((id) => !ids.has(id)),
    };
  }
  return result;
}

export function personLabel(name: string | undefined, username?: string): string {
  if (!name) return username ?? "";
  return username && username !== name ? `${name} (${username})` : name;
}

export type FoundPerson = z.infer<typeof foundPersonSchema>;
export type ListMember = z.infer<typeof listMemberSchema>;
export type ListInvitation = z.infer<typeof listInvitationSchema>;
export type OpenInvitations = { items: ListInvitation[]; more: boolean };

/** The people of an account's shared lists, and its invitations. */
export class Sharing {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetcher: Fetch = (input, init) => fetch(input, init)
  ) {}

  async members(list: string, signal?: AbortSignal): Promise<ListMember[]> {
    return (await this.get(this.people(list), listResponseSchema(listMemberSchema), signal)).items;
  }

  async restoredNames(
    lists: readonly string[],
    signal: AbortSignal
  ): Promise<ReadonlyMap<string, string>> {
    const names = new Map<string, string>();
    for (const list of lists) {
      if (signal.aborted) break;
      try {
        for (const { id, name, username } of await this.members(list, signal)) {
          names.set(id, personLabel(name, username));
        }
      } catch {
        // A list can already be gone while other restored lists still need review.
      }
    }
    return names;
  }

  /** The caller's current access to a list. A missing list and lost access are equivalent here. */
  async role(list: string): Promise<ListRole | undefined> {
    try {
      return (await this.members(list)).find((member) => member.you && member.joined)?.role;
    } catch (error) {
      if (!(error instanceof VaultFailure) || error.httpStatus !== 404) throw error;
      return undefined;
    }
  }

  async find(list: string, account: string): Promise<FoundPerson> {
    const path = `${apiRoutes.lists}/${encodeURIComponent(list)}/people`;
    return parsed(await this.request("POST", path, { account }), foundPersonSchema);
  }

  async invite(list: string, body: InviteMemberRequest) {
    return parsed(await this.request("POST", this.people(list), body), invitedMemberSchema);
  }

  setRole(list: string, member: string, body: MemberRoleRequest): Promise<void> {
    return this.send("PATCH", `${this.people(list)}/${member}`, body);
  }

  /** Removes someone from a list, or takes the account itself out of it. */
  async remove(list: string, member: string, keys?: unknown) {
    const path = `${this.people(list)}/${encodeURIComponent(member)}/remove`;
    return parsed(await this.request("POST", path, { keys }), removedMemberSchema);
  }

  /** The oldest open invitations, page by page until it has at least `count`. */
  async invitations(count = 1): Promise<OpenInvitations> {
    const schema = listResponseSchema(listInvitationSchema);
    const items: ListInvitation[] = [];
    let more = true;
    while (more && items.length < count) {
      const page = await this.get(`${apiRoutes.invitations}?offset=${items.length}`, schema);
      items.push(...page.items);
      more = page.items.length > 0 && items.length < page.total;
    }
    return { items, more };
  }

  accept(invitation: string): Promise<void> {
    return this.send("POST", `${apiRoutes.invitations}/${invitation}/accept`);
  }

  decline(invitation: string): Promise<void> {
    return this.send("DELETE", `${apiRoutes.invitations}/${invitation}`);
  }

  declineAll(): Promise<void> {
    return this.send("DELETE", apiRoutes.invitations);
  }

  private people(list: string): string {
    return `${apiRoutes.lists}/${encodeURIComponent(list)}/members`;
  }

  private async get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    return responseData(await this.request("GET", path, undefined, signal), schema);
  }

  private async send(method: string, path: string, body?: unknown): Promise<void> {
    await this.request(method, path, body);
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    let response: Response;
    try {
      response = await accountRequest(this.fetcher, `${baseUrl(this.url)}${path}`, {
        method,
        signal,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error("The server cannot be reached.");
    }
    if (response.ok) return response;
    const json: unknown = await response.json().catch(() => undefined);
    const bodyError = errorResponseSchema.safeParse(json).data;
    const detail = bodyError?.error ?? `The server answered ${response.status}.`;
    throw new VaultFailure(detail, "error", bodyError?.code, undefined, response.status);
  }
}
