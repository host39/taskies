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
import type { Change, Kind, Rows, Snapshot } from "@web/store/types";
import { baseUrl } from "@web/sync/auth";
import { accountRequest } from "@web/sync/request";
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
export function roleOf(accounts: Account[], project: Project | undefined): ListRole | undefined {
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

/** The group that encrypts a list of the account, once it has one. */
export function groupOf(account: Account, list: string): string | undefined {
  const { groups, joined, shares } = readState(account.state);
  // The server does not get to say which group an own list is encrypted for.
  return groups?.[list] ?? (isJoined(shares?.[list]?.role) ? joined?.[list] : undefined);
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
    const role = roleOf(accounts, project);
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

export type FoundPerson = z.infer<typeof foundPersonSchema>;
export type ListMember = z.infer<typeof listMemberSchema>;
export type ListInvitation = z.infer<typeof listInvitationSchema>;

/** The people of an account's shared lists, and its invitations. */
export class Sharing {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetcher: Fetch = (input, init) => fetch(input, init)
  ) {}

  async members(list: string): Promise<ListMember[]> {
    return (await this.get(this.people(list), listResponseSchema(listMemberSchema))).items;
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

  async invitations(): Promise<ListInvitation[]> {
    const schema = listResponseSchema(listInvitationSchema);
    return (await this.get(apiRoutes.invitations, schema)).items;
  }

  accept(invitation: string): Promise<void> {
    return this.send("POST", `${apiRoutes.invitations}/${invitation}/accept`);
  }

  decline(invitation: string): Promise<void> {
    return this.send("DELETE", `${apiRoutes.invitations}/${invitation}`);
  }

  private people(list: string): string {
    return `${apiRoutes.lists}/${encodeURIComponent(list)}/members`;
  }

  private async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return schema.parse(await (await this.request("GET", path)).json());
  }

  private async send(method: string, path: string, body?: unknown): Promise<void> {
    await this.request(method, path, body);
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await accountRequest(this.fetcher, `${baseUrl(this.url)}${path}`, {
        method,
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
    throw new VaultFailure(detail, "error", bodyError?.code);
  }
}
