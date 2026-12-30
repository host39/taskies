import {
  authRoutes,
  sharingBodySchema,
  sharingChangedBodySchema,
  sharingChangedSchema,
  sharingGroupBodySchema,
  sharingPageBodySchema,
  sharingPersonListBodySchema,
  sharingResponseSchema,
  sharingTrustSchema,
  userResponseSchema,
} from "@rsauth/contracts";
import { apiRoutes, type CleanListKeysRequest } from "@taskies/contracts";
import type { Project } from "@taskies/wasm";
import {
  type Access,
  type Familiarity,
  isShared,
  isVaultError,
  type ListGroup,
  ListKeys,
  type ListOperation,
  type ListProblem,
  openPart,
  type PublicKey,
  type Replacement,
  type RetiredKey,
  type SharingState,
  type SharingUpdate,
  type VaultHeader,
} from "@taskies/wasm/crypto";
import type { ListInvitation } from "@web/sync/shares";
import { type DataKey, SyncError, type VaultInput } from "@web/sync/types";
import { AuthRoutes, parsed, refused, told, VaultFailure } from "@web/sync/vault";
import { z } from "zod";

const SHARING = `/api${authRoutes.sharing}`;
const GROUPS = `/api${authRoutes.sharingGroups}`;
const PEOPLE_LIMIT = 100;

const meSchema = z.object({ data: userResponseSchema.pick({ id: true }) });

/** `/api/auth/sharing` of a Taskies server. */
export class SharingRoutes extends AuthRoutes {
  /** The account's id on the server. */
  async me(input: VaultInput): Promise<string> {
    return (await parsed(await this.send(input, `/api${authRoutes.me}`, "GET"), meSchema)).data.id;
  }

  /** The sealed sharing key, `undefined` before the account has one. */
  async get(input: VaultInput): Promise<SharingState | undefined> {
    const response = await this.send(input, SHARING, "GET");
    return response.status === 404 ? undefined : (await parsed(response, sharingBodySchema)).data;
  }

  async save(input: VaultInput, update: SharingUpdate): Promise<SharingState> {
    return (await parsed(await this.send(input, SHARING, "PUT", update), sharingBodySchema)).data;
  }

  async page(input: VaultInput, query: string) {
    const path = query ? `${GROUPS}?${query}` : GROUPS;
    return (await parsed(await this.send(input, path, "GET"), sharingPageBodySchema)).data;
  }

  async readGroup(input: VaultInput, id: string, from: number) {
    const response = await this.send(input, `${this.path(id)}?from=${from}`, "GET");
    return response.status === 404
      ? undefined
      : (await parsed(response, sharingGroupBodySchema)).data;
  }

  async people(input: VaultInput, accounts: string[]) {
    const people: z.infer<typeof sharingPersonListBodySchema>["items"] = [];
    for (let offset = 0; offset < accounts.length; offset += PEOPLE_LIMIT) {
      const response = await this.send(input, `/api${authRoutes.sharingPeople}`, "POST", {
        accounts: accounts.slice(offset, offset + PEOPLE_LIMIT),
      });
      people.push(...(await parsed(response, sharingPersonListBodySchema)).items);
    }
    return people;
  }

  async changes(input: VaultInput, body: unknown) {
    const response = await this.send(input, `/api${authRoutes.sharingChanges}`, "POST", body);
    return (await parsed(response, sharingChangedBodySchema)).data;
  }

  async clean(input: VaultInput, body: CleanListKeysRequest) {
    return parsed(
      await this.send(input, apiRoutes.cleanListKeys, "POST", body),
      sharingChangedSchema
    );
  }

  accept(input: VaultInput, id: string): Promise<void> {
    return this.tell(input, `${this.path(id)}/accept`, "POST");
  }

  /** Lets the owner of a group invite the account again after it left. */
  async rejoin(input: VaultInput, id: string): Promise<void> {
    const response = await this.send(input, `${this.path(id)}/rejoin`, "POST");
    // 404: it did not leave, so nothing is in the way.
    if (response.status !== 404) await told(response);
  }

  private path(id: string): string {
    return `/api${authRoutes.sharingGroup(id)}`;
  }
}

/** Why a list's key cannot be used now. */
export class GroupError extends Error {
  constructor(
    message: string,
    /** The person whose key has to be checked first. */
    readonly person?: string
  ) {
    super(message);
    this.name = "GroupError";
  }
}

export class GroupUnavailable extends GroupError {}

/** Whether a membership removal can proceed while its keys are temporarily out of reach. */
export function canRemoveWithoutKeys(error: unknown): boolean {
  return (
    error instanceof GroupUnavailable || (error instanceof VaultFailure && error.httpStatus === 503)
  );
}

/** A person's key, for the screen that asks about it. */
export type PersonKey = {
  id: string;
  key: PublicKey;
  /** Six groups of five digits, the same on the person's own devices. */
  code: string;
  familiarity: Familiarity;
};

const snapshotSchema = z.object({
  account: z.string(),
  url: z.string(),
  user: z.uuid(),
  sharing: sharingResponseSchema,
});

export const sharingSeenSchema = z.object({
  kid: z.string(),
  revision: z.number(),
  snapshot: snapshotSchema.optional().catch(undefined),
});

export type SharingSeen = z.infer<typeof sharingSeenSchema>;

const changedTrust = z.object({ trust: sharingTrustSchema.optional() });

const CONFLICT = "SHARING_CONFLICT";

type SendChange = (keys?: unknown) => Promise<z.infer<typeof sharingChangedSchema> | undefined>;
type ListRemoval = CleanListKeysRequest["absent"][number] & { kind: "remove" };

export class Groups {
  private problems = new Map<string, ListProblem>();
  private readonly observed = new Map<string, Set<string>>();
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly routes: SharingRoutes,
    private input: VaultInput,
    readonly key: DataKey,
    readonly access: Access,
    readonly user: string,
    private readonly lists: ListKeys,
    private sharing: SharingState,
    private readonly offline?: SyncError
  ) {}

  static async load(
    routes: SharingRoutes,
    input: VaultInput,
    key: DataKey,
    access: Access,
    seen?: SharingSeen,
    ring?: string,
    retired?: RetiredKey[]
  ): Promise<Groups> {
    const user = await routes.me(input);
    const sharing = await routes.get(input);
    if (!sharing) throw new GroupError(FORGED);
    const revision = seen?.kid === key.kid ? seen.revision : 0;
    const lists = ListKeys.open(key, user, access, sharing, revision, ring, retired);
    return new Groups(routes, input, key, access, user, lists, sharing);
  }

  static cached(
    routes: SharingRoutes,
    input: VaultInput,
    key: DataKey,
    access: Access,
    seen: SharingSeen,
    ring: string,
    offline: SyncError
  ): Groups {
    const { snapshot } = seen;
    if (
      !snapshot ||
      snapshot.account !== input.account.id ||
      snapshot.url !== input.account.url ||
      seen.kid !== key.kid ||
      snapshot.sharing.revision !== seen.revision
    )
      throw offline;
    const { user, sharing } = snapshot;
    let lists: ListKeys;
    try {
      lists = ListKeys.open(key, user, access, sharing, seen.revision, ring);
    } catch (error) {
      if (
        isVaultError(error, "Invalid") ||
        isVaultError(error, "Damaged") ||
        isVaultError(error, "Forged") ||
        isVaultError(error, "OtherKey")
      )
        throw offline;
      throw error;
    }
    // A failed unseal normally starts a fresh ring, which needs a server round to be useful.
    if (lists.seal() !== ring) {
      lists.free();
      throw offline;
    }
    return new Groups(routes, input, key, access, user, lists, sharing, offline);
  }

  refresh(input: VaultInput): void {
    this.input = input;
  }

  get seen(): SharingSeen {
    const { id, url } = this.input.account;
    return {
      kid: this.key.kid,
      revision: this.lists.revision(),
      snapshot: { account: id, url, user: this.user, sharing: this.sharing },
    };
  }

  read(): Promise<void> {
    return this.current(() => this.readNow());
  }

  private async readNow(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        let query: string | undefined = this.lists.begin();
        while (query !== undefined) {
          query = this.lists.add(await this.routes.page(this.input, query));
        }
        if (this.lists.behind()) {
          const sharing = await this.stored();
          this.lists.load(sharing);
          this.sharing = sharing;
        }
        const answers: [string, unknown][] = [];
        for (const { id, from } of this.lists.apply()) {
          answers.push([id, (await this.routes.readGroup(this.input, id, from)) ?? null]);
        }
        this.problems = new Map(
          this.lists.retry(answers).map((problem) => [problem.group, problem])
        );
        await this.keepTrust();
        return;
      } catch (error) {
        if (attempt || !refused(error, CONFLICT)) throw error;
      }
    }
  }

  private async stored(): Promise<SharingState> {
    const sharing = await this.routes.get(this.input);
    if (!sharing) throw new GroupError(FORGED);
    return sharing;
  }

  private async keepTrust(): Promise<void> {
    const update = this.lists.unsaved();
    if (!update) return;
    this.sharing = await this.routes.save(this.input, update);
    this.lists.saved(this.sharing.revision);
  }

  // A dialog and sync can share the ring, so neither may interrupt the other's round or plan.
  private current<T>(action: () => Promise<T>): Promise<T> {
    if (this.offline) return Promise.reject(this.offline);
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private change(
    operations: () => ListOperation[],
    giving: boolean,
    send?: SendChange
  ): Promise<boolean> {
    return this.current(async () => {
      for (let attempt = 1; ; attempt++) {
        this.lists.forgetPeople();
        await this.readNow();
        try {
          const plan = await this.plan(operations(), giving);
          return await this.commit(plan, send);
        } catch (error) {
          if (refused(error, "LEFT_GROUP")) throw new GroupError(REJOIN);
          if (attempt === 3 || !refused(error, CONFLICT)) throw error;
        }
      }
    });
  }

  private async commit(
    plan: { request: unknown } | undefined,
    send?: SendChange
  ): Promise<boolean> {
    if (!plan) {
      await send?.();
      return false;
    }
    const { request } = plan;
    const { trust } = changedTrust.parse(request);
    const receipt = send
      ? sharingChangedSchema.safeParse(await send(request)).data
      : await this.routes.changes(this.input, request);
    if (!receipt) {
      throw new GroupError("The server did not confirm the change to the list key.");
    }
    this.lists.done(receipt);
    if (trust && receipt.revision !== undefined) {
      this.sharing = { ...this.sharing, trust: trust.sealed, revision: receipt.revision };
    }
    return true;
  }

  private async plan(
    operations: ListOperation[],
    giving: boolean
  ): Promise<{ request: unknown } | undefined> {
    for (;;) {
      try {
        const plan = this.lists.plan(operations);
        if (!plan || "request" in plan) return plan;
        await this.knowPeople(plan.people, giving);
      } catch (error) {
        const person = stranger(error);
        if (!person) throw error;
        if (giving) throw new GroupError("Check this person's key first.", person);
        this.lists.leaveOut(person);
      }
    }
  }

  private async knowPeople(accounts: string[], giving: boolean): Promise<void> {
    const people = await this.routes.people(this.input, accounts);
    this.lists.know(accounts, people);
    if (this.access !== "end_to_end") return;
    for (const { account, publicKey } of people) {
      if (this.lists.familiarity(account, publicKey) !== "changed") continue;
      if (giving) throw new GroupError("Check this person's key first.", account);
      this.lists.leaveOut(account);
    }
  }

  group(id: string): ListGroup | undefined {
    return this.lists.group(id);
  }

  available(id: string): boolean {
    return Boolean(this.group(id)) && !this.problems.has(id);
  }

  private requireGroup(id: string): ListGroup {
    const problem = this.problems.get(id);
    if (problem?.account) {
      throw new GroupError("Check the key of the owner of a shared list first.", problem.account);
    }
    const group = this.group(id);
    if (group && !problem) return group;
    throw new GroupError(problem ? FORGED : NO_KEY);
  }

  writing(id: string): DataKey {
    if (this.offline) throw this.offline;
    this.requireGroup(id);
    const key = this.lists.writing(id);
    if (!key) throw new GroupError(NO_KEY);
    return key;
  }

  keyFor(id: string, kid: string): DataKey {
    return this.lists.key(id, kid);
  }

  admitRecord(id: string, kid: string): DataKey {
    if (this.offline) throw this.offline;
    return this.lists.admit(id, kid);
  }

  beforeRecords(owned: string[]): void {
    if (this.offline) throw this.offline;
    this.lists.beforeRecords();
    // A later key refresh can include invitations newer than the Taskies membership response.
    this.observed.clear();
    for (const id of owned) {
      const group = this.managed(id);
      if (group) this.observed.set(id, new Set(group.people.map(({ account }) => account)));
    }
  }

  afterRecords(completed: string[]): void {
    if (this.offline) throw this.offline;
    this.lists.afterRecords(completed);
  }

  seal(): string {
    return this.lists.seal();
  }

  free(): void {
    this.lists.free();
  }

  async invited({
    list,
    project,
    owner,
  }: Pick<ListInvitation, "list" | "project" | "owner">): Promise<string> {
    const problem = new GroupError("This invitation cannot be read.");
    if (!isShared(project) || project.list !== list) throw problem;
    const group = this.requireGroup(project.group);
    if (!group.people.some((person) => person.manager && person.account === owner)) throw problem;
    try {
      const key = this.keyFor(project.group, project.shared.kid);
      return (openPart(key, "shared", "projects", list, project.shared) as Project).name;
    } catch {
      throw problem;
    }
  }

  async has(id: string): Promise<boolean> {
    return Boolean(this.group(id) || this.problems.has(id));
  }

  join(id: string): Promise<void> {
    return this.current(async () => {
      await this.readNow();
      await this.routes.accept(this.input, id);
      await this.readNow();
    });
  }

  rejoin(id: string): Promise<void> {
    return this.current(async () => {
      await this.readNow();
      await this.routes.rejoin(this.input, id);
    });
  }

  async lacking(id: string, people: string[]): Promise<string[]> {
    const current = new Set(this.requireGroup(id).people.map(({ account }) => account));
    const changed = new Set(this.lists.changed());
    return people.filter((person) => !current.has(person) || changed.has(person));
  }

  async create(): Promise<string> {
    const group = crypto.randomUUID();
    await this.change(() => [{ kind: "create", group }], false);
    return group;
  }

  async person(id: string): Promise<PersonKey | undefined> {
    if (this.offline) throw this.offline;
    const [found] = await this.routes.people(this.input, [id]);
    const key = found?.publicKey;
    if (!key) return undefined;
    return {
      id,
      key,
      code: this.lists.codeOf(id, key),
      familiarity: this.lists.familiarity(id, key),
    };
  }

  get code(): string {
    return this.lists.code();
  }

  accept({ id, key }: PersonKey, verified: boolean): Promise<void> {
    return this.current(async () => {
      await this.readNow();
      this.lists.accept(id, key, verified);
      await this.keepTrust();
      if ([...this.problems.values()].some((problem) => problem.account === id)) {
        await this.readNow();
      }
    });
  }

  async admit(id: string, person: string): Promise<void> {
    await this.add(id, person);
  }

  /** Sends the invitation and its key change together. */
  async give(id: string, person: string, send: SendChange): Promise<void> {
    await this.add(id, person, async (keys) => {
      try {
        return await send(keys);
      } catch (error) {
        // A prior departure needs the person's consent before they can receive the key.
        if (keys !== undefined && refused(error, "LEFT_GROUP")) await send();
        throw error;
      }
    });
  }

  /** Sends a removal even if this device has no key that it can rotate. */
  async take(id: string, person: string, send: SendChange): Promise<void> {
    let sending = false;
    try {
      await this.change(
        () => {
          const group = this.group(id);
          return this.available(id) &&
            group?.manages &&
            !group.private &&
            person !== this.user &&
            group.people.some(({ account }) => account === person)
            ? [{ kind: "remove", group: id, people: [person] }]
            : [];
        },
        false,
        (keys) => {
          sending = true;
          return send(keys);
        }
      );
    } catch (error) {
      if (sending || !canRemoveWithoutKeys(error)) throw error;
      await send();
    }
  }

  private async add(id: string, person: string, send?: SendChange): Promise<void> {
    if (this.access === "server") {
      const found = await this.person(person);
      if (found && (found.familiarity === "new" || found.familiarity === "changed")) {
        await this.accept(found, false);
      }
    }
    await this.change(
      () => {
        const group = this.requireGroup(id);
        return group.private
          ? [{ kind: "share", group: id, people: [person], inside: [] }]
          : [{ kind: "add", group: id, people: [person] }];
      },
      true,
      send
    );
  }

  async settle(peopleByGroup: Map<string, Set<string>>): Promise<boolean> {
    let removals = this.removals(peopleByGroup);
    let changed = false;
    if (removals.length) {
      try {
        changed = await this.change(
          () => {
            removals = this.removals(peopleByGroup);
            return removals;
          },
          false,
          async (keys) => {
            if (keys === undefined) return;
            const absent = removals.map(({ group, people }) => ({ group, people }));
            return this.routes.clean(this.input, { absent, keys });
          }
        );
      } catch (error) {
        if (!refused(error, "LIST_MEMBERS_CHANGED")) throw error;
      }
    }
    const chores = () => this.lists.chores();
    while (chores().length && (await this.change(chores, false))) {
      changed = true;
    }
    return changed;
  }

  private managed(id: string): ListGroup | undefined {
    const group = this.group(id);
    return group?.manages && !group.private && !this.problems.has(id) ? group : undefined;
  }

  private removals(peopleByGroup: Map<string, Set<string>>): ListRemoval[] {
    const operations: ListRemoval[] = [];
    for (const [id, people] of peopleByGroup) {
      const observed = this.observed.get(id);
      if (!observed) continue;
      const group = this.managed(id);
      if (!group) continue;
      const removed = group.people
        .map(({ account }) => account)
        .filter(
          (account) => account !== this.user && observed.has(account) && !people.has(account)
        );
      if (removed.length) operations.push({ kind: "remove", group: id, people: removed });
    }
    return operations;
  }

  rotation(header: VaultHeader, replacement: Replacement, seen: number | null, closing: boolean) {
    return this.current(async () => {
      await this.readNow();
      if (closing && this.problems.size) {
        throw new GroupError(
          "Sync this account first, so that this device can open every shared list."
        );
      }
      return closing
        ? this.lists.enableEndToEnd(header, replacement, seen)
        : this.lists.rotate(header, replacement, seen);
    });
  }
}

const REJOIN =
  "This person left the list before. They have to choose Allow in their invitation first. Then choose Check Code.";
const NO_KEY = "This account has no key for a shared list.";
const FORGED =
  "The sharing keys on the server are older than, or do not match, what this device knows.";

/** The account whose key a call refused. */
function stranger(error: unknown): string | undefined {
  if (!isVaultError(error, "Untrusted") && !isVaultError(error, "KeyChanged")) return undefined;
  return (error as Error & { account?: string }).account;
}

/** True when sharing keys are out of reach for a reason that does not concern other records. */
export function isGroupProblem(error: unknown): boolean {
  return error instanceof GroupError || (error instanceof SyncError && error.status === "error");
}
