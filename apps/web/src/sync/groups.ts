// The keys of shared lists on encrypted accounts (`docs/e2ee.md`, "Shared Lists"; rsauth ADR-024).
// Every encrypted account has a sharing key, and every shared list a group with a key of its own
// that is encrypted for each member. This keeps what an account has open in memory, reads the
// server's groups, and changes them. The cryptography is `@taskies/wasm/crypto`.

import type { Project } from "@taskies/wasm";
import {
  type Access,
  acceptKey,
  type CarriedSharing,
  type ChangedGroup,
  changeGroup,
  createGroup,
  type Familiarity,
  familiarity,
  type Group,
  type GroupChange,
  type GroupState,
  generateIdentity,
  groupKeys,
  isShared,
  isVaultError,
  keyCode,
  openGroup,
  openPart,
  openSharing,
  type PublicKey,
  publicKey,
  replaceIdentity,
  type Seat,
  type SharingState,
  type SharingUpdate,
  saveSharing,
  type Trust,
} from "@taskies/wasm/crypto";
import type { ListInvitation } from "@web/sync/shares";
import { type DataKey, SyncError, type VaultInput } from "@web/sync/types";
import { AuthRoutes, parsed, refused, told, VaultFailure } from "@web/sync/vault";
import { z } from "zod";

const SHARING = "/api/auth/sharing";
const GROUPS = `${SHARING}/groups`;

const publicKeySchema = z.object({
  scheme: z.string(),
  encryption: z.string(),
  signing: z.string(),
});
const personSchema = z.object({ data: publicKeySchema });
const sharingSchema = z.object({
  data: z.object({
    revision: z.number().int(),
    kid: z.string(),
    publicKey: publicKeySchema,
    sealed: z.string(),
    trust: z.string(),
  }),
});
const placeSchema = z.object({
  id: z.string(),
  epoch: z.number().int(),
  manager: z.boolean(),
  /** The account said yes. Before that it is only invited. */
  accepted: z.boolean(),
});
const placesSchema = z.object({ items: z.array(placeSchema) });
const groupSchema = z.object({ data: z.record(z.string(), z.unknown()) });
const meSchema = z.object({ data: z.object({ id: z.string() }) });

/** The account's place in a group, as the server says. */
type Place = z.infer<typeof placeSchema>;

/** `/api/auth/sharing` of a Taskies server. */
export class SharingRoutes extends AuthRoutes {
  /** The account's id on the server. */
  async me(input: VaultInput): Promise<string> {
    return (await parsed(await this.send(input, "/api/auth/me", "GET"), meSchema)).data.id;
  }

  /** The sealed sharing key, `undefined` before the account has one. */
  async get(input: VaultInput): Promise<SharingState | undefined> {
    const response = await this.send(input, SHARING, "GET");
    return response.status === 404 ? undefined : (await parsed(response, sharingSchema)).data;
  }

  async save(input: VaultInput, update: SharingUpdate): Promise<SharingState> {
    return (await parsed(await this.send(input, SHARING, "PUT", update), sharingSchema)).data;
  }

  /** Another account's public key, `undefined` when it has none. */
  async person(input: VaultInput, id: string): Promise<PublicKey | undefined> {
    const path = `${SHARING}/people/${encodeURIComponent(id)}`;
    const response = await this.send(input, path, "GET");
    return response.status === 404 ? undefined : (await parsed(response, personSchema)).data;
  }

  async places(input: VaultInput): Promise<Place[]> {
    return (await parsed(await this.send(input, GROUPS, "GET"), placesSchema)).items;
  }

  /** What opens a group, with its headers from epoch `from` on. */
  async group(input: VaultInput, id: string, from?: number): Promise<GroupState> {
    const query = from === undefined ? "" : `?from=${from}`;
    const response = await this.send(input, `${this.path(id)}${query}`, "GET");
    return (await parsed(response, groupSchema)).data;
  }

  create(input: VaultInput, change: GroupChange): Promise<void> {
    return this.tell(input, GROUPS, "POST", change);
  }

  change(input: VaultInput, id: string, change: GroupChange): Promise<void> {
    return this.tell(input, this.path(id), "PUT", change);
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
    return `${GROUPS}/${encodeURIComponent(id)}`;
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

/** A person's key, for the screen that asks about it. */
export type PersonKey = {
  id: string;
  key: PublicKey;
  /** Six groups of five digits, the same on the person's own devices. */
  code: string;
  familiarity: Familiarity;
};

/** The highest revision of the sharing key this device saw, and the data key it was under. */
export type SharingSeen = { kid: string; revision: number };

export type GroupMark = { epoch: number; kid: string };

const CONFLICT = "SHARING_CONFLICT";

/** An account's sharing key, what it knows about others, and the groups it opened. */
export class Groups {
  /** The account's id on the server. */
  user = "";
  private identity = "";
  private trust: Trust = {};
  private revision = 0;
  /** What this device saw last, also before the server's sharing key was checked against it. */
  private last: SharingSeen | undefined;
  private readonly opened = new Map<string, Group>();
  /** Keys of groups that were missing after reading the group again. */
  private readonly asked = new Set<string>();
  private listed: Map<string, Place> | undefined;
  /** The last operation: a sync and a dialog use the same keys, one after the other. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly routes: SharingRoutes,
    private input: VaultInput,
    readonly key: DataKey,
    readonly access: Access
  ) {}

  /**
   * Opens the account's sharing key, and makes one when it has none. Only the account's current
   * key opens it: whoever holds one that was replaced could seal a sharing key of their own.
   */
  static async load(
    routes: SharingRoutes,
    input: VaultInput,
    key: DataKey,
    access: Access,
    seen?: SharingSeen
  ): Promise<Groups> {
    const groups = new Groups(routes, input, key, access);
    groups.user = await routes.me(input);
    groups.last = seen;
    await groups.read();
    return groups;
  }

  /** Starts over with what the server says now; `input` has the current session. */
  refresh(input: VaultInput): void {
    this.input = input;
    this.listed = undefined;
    this.asked.clear();
  }

  get seen(): SharingSeen | undefined {
    return this.last;
  }

  /**
   * Reads the sharing key and what the account accepted. A server that has none, although this
   * device saw one, would make every changed key of another person look like a first one.
   */
  private async read(): Promise<void> {
    const stored = await this.routes.get(this.input);
    if (!stored) {
      if (this.last) throw new GroupError(FORGED);
      await this.save(generateIdentity(this.user), {});
      return;
    }
    const { kid } = this.key;
    if (stored.kid !== kid) throw new GroupError(OTHER_KEY);
    // The server counts on when the account's key is replaced. This device may not have seen it.
    const lowest = this.last?.kid === kid ? this.last.revision : 0;
    let open: { identity: string; trust: Trust };
    try {
      open = openSharing(stored, this.key, this.user, lowest, this.access);
    } catch {
      throw new GroupError(FORGED);
    }
    this.revision = stored.revision;
    this.last = { kid, revision: stored.revision };
    this.identity = open.identity;
    this.trust = open.trust;
  }

  /**
   * The sharing state to carry over to a new data key. With `fresh`, a new sharing key takes the
   * old one's place. The trust keeps every group first: one that the old sharing key signed and it
   * does not know is refused afterwards.
   */
  carry(fresh = true): Promise<CarriedSharing> {
    return this.current(async () => {
      for (const id of (await this.places()).keys()) {
        await this.openNow(id).catch((error: unknown) => {
          if (!isGroupProblem(error)) throw error;
        });
      }
      const next = fresh
        ? replaceIdentity(this.trust, this.identity)
        : { identity: this.identity, trust: this.trust };
      return { identity: next.identity, trust: next.trust, revision: this.revision };
    });
  }

  /** The ids of the groups this account manages. */
  async managed(): Promise<string[]> {
    return [...(await this.places()).values()].filter((place) => place.manager).map(({ id }) => id);
  }

  /** Reads everything again, after another device changed it. */
  async reload(): Promise<void> {
    this.opened.clear();
    this.listed = undefined;
    await this.read();
  }

  /** Stores the sharing key and trust, and keeps them once the server took them. */
  private async save(identity: string, trust: Trust): Promise<void> {
    const update = saveSharing(identity, this.key, trust, this.revision);
    const stored = await this.routes.save(this.input, update);
    this.revision = stored.revision;
    this.last = { kid: this.key.kid, revision: stored.revision };
    this.identity = identity;
    this.trust = trust;
  }

  /** Runs `action` after the operations before it. */
  private current<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => this.retried(action));
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Runs `action` again on what the server has when another device was faster. */
  private async retried<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (!refused(error, CONFLICT)) throw error;
      await this.reload();
      return action();
    }
  }

  private async places(): Promise<Map<string, Place>> {
    this.listed ??= new Map(
      (await this.routes.places(this.input)).map((place) => [place.id, place])
    );
    return this.listed;
  }

  /** Opens a group, after checking everything the server says about it. Throws `GroupError`. */
  open(id: string): Promise<Group> {
    return this.current(() => this.openNow(id));
  }

  private async openNow(id: string): Promise<Group> {
    const place = (await this.places()).get(id);
    if (!place) throw new GroupError(NO_KEY);
    const held = this.opened.get(id);
    if (held && held.header.epoch === place.epoch) return held;
    const state = await this.routes.group(this.input, id, this.trust.groups?.[id]?.epoch);
    const { group, trust } = guarded(() =>
      openGroup(this.identity, this.trust, id, state, this.access)
    );
    if (this.trust.groups?.[id]?.epoch !== group.header.epoch) {
      await this.save(this.identity, trust);
    }
    this.opened.set(id, group);
    place.epoch = group.header.epoch;
    return group;
  }

  /** The key everything new in a group is encrypted with, or its earlier one `kid`. */
  async keys(id: string, kid?: string): Promise<DataKey> {
    const group = await this.open(id);
    try {
      return groupKeys(group, kid);
    } catch {
      const wanted = `${id} ${kid}`;
      if (this.asked.has(wanted)) throw new GroupError(FORGED);
      this.asked.add(wanted);
    }
    // The owner may have replaced the key since this run read the groups.
    this.listed = undefined;
    const renewed = await this.open(id);
    return guarded(() => groupKeys(renewed, kid));
  }

  /** The group's key ids from newest to oldest. */
  async kids(id: string): Promise<string[]> {
    const { header, past } = await this.open(id);
    const previous = new Map(past.map(({ kid, nextKid }) => [nextKid, kid]));
    const kids = new Set([header.kid]);
    let older = previous.get(header.kid);
    while (older !== undefined && !kids.has(older)) {
      kids.add(older);
      older = previous.get(older);
    }
    return [...kids];
  }

  async heads(ids: string[], known: Record<string, GroupMark>): Promise<Record<string, GroupMark>> {
    try {
      return await this.current(async () => {
        const places = await this.places();
        const heads = new Map<string, GroupMark>();
        for (const id of ids) {
          const place = places.get(id);
          if (!place) continue;
          const mark = known[id];
          if (mark?.epoch === place.epoch) {
            heads.set(id, mark);
            continue;
          }
          const group = await this.openNow(id).catch((error: unknown) => {
            if (!isGroupProblem(error) || refused(error, CONFLICT)) throw error;
          });
          if (group) heads.set(id, { epoch: group.header.epoch, kid: group.header.kid });
        }
        return Object.fromEntries(heads);
      });
    } catch (error) {
      if (!isGroupProblem(error)) throw error;
      return {};
    }
  }

  /** The name of an encrypted list somebody invites this account to. */
  async invited({
    list,
    project,
    owner,
  }: Pick<ListInvitation, "list" | "project" | "owner">): Promise<string> {
    const problem = new GroupError("This invitation cannot be read.");
    if (!isShared(project) || project.list !== list) throw problem;
    const key = await this.keys(project.group, project.shared.kid);
    // The group says who manages it; the server only says whose invitation this is.
    const { members } = (await this.open(project.group)).header;
    if (!members.some((member) => member.manager && member.account === owner)) throw problem;
    try {
      const { name } = openPart(key, "shared", "projects", list, project.shared) as Project;
      return name;
    } catch {
      throw problem;
    }
  }

  /** Whether the owner of a group gave this account its key. */
  async has(id: string): Promise<boolean> {
    return (await this.places()).has(id);
  }

  /** Says yes to a group: the person joins the list it encrypts. */
  async join(id: string): Promise<void> {
    await this.routes.accept(this.input, id);
    this.listed = undefined;
  }

  /** Lets the owner of a group give this account its key again after it left. */
  rejoin(id: string): Promise<void> {
    return this.routes.rejoin(this.input, id);
  }

  /** Who of `people` cannot open what a group encrypts: never let in, or with another key now. */
  async lacking(id: string, people: string[]): Promise<string[]> {
    const { header, members } = await this.open(id);
    const keys = await Promise.all(people.map((person) => this.routes.person(this.input, person)));
    return people.filter((person, index) => {
      const seat = header.members.find((member) => member.account === person);
      return !members.includes(person) || seat?.signing !== keys[index]?.signing;
    });
  }

  /** A new group with this account alone in it, and its id. */
  async create(): Promise<string> {
    return this.current(async () => {
      const made = createGroup(this.identity, this.key, this.trust, this.access);
      await this.routes.create(this.input, made.change);
      return this.keep(made);
    });
  }

  private async keep({ group, trust }: ChangedGroup): Promise<string> {
    const { group: id, epoch } = group.header;
    this.opened.set(id, group);
    this.listed?.set(id, { id, epoch, manager: true, accepted: true });
    await this.save(this.identity, trust);
    return id;
  }

  /** A person's key and what this account knows about it; `undefined` when they have none. */
  async person(id: string): Promise<PersonKey | undefined> {
    const key = await this.routes.person(this.input, id);
    if (!key) return undefined;
    return { id, key, code: keyCode(id, key), familiarity: familiarity(this.trust, id, key) };
  }

  /** This account's own code, for others to compare. */
  get code(): string {
    return keyCode(this.user, publicKey(this.identity));
  }

  /** Accepts a person's key: `verified` when somebody compared the code. */
  async accept({ id, key }: PersonKey, verified: boolean): Promise<void> {
    await this.current(() => this.save(this.identity, acceptKey(this.trust, id, key, verified)));
  }

  /** Gives a person whose key was accepted the key of a group. */
  async admit(id: string, person: string): Promise<void> {
    await this.current(async () => {
      const group = await this.openNow(id);
      const found = await this.person(person);
      const known = found?.familiarity;
      // While the server can open the account nothing is compared: it holds the keys anyway.
      if (found && this.access === "server" && (known === "new" || known === "changed")) {
        await this.save(this.identity, acceptKey(this.trust, person, found.key, false));
      } else if (known !== "accepted" && known !== "verified") {
        throw new GroupError("Check this person's key first.", person);
      }
      const others = group.members.filter((member) => member !== person);
      try {
        await this.change(group, [...others, person], false);
      } catch (error) {
        // The server names no code of its own for somebody who left the group.
        if (error instanceof VaultFailure && error.message === LEFT) throw new GroupError(REJOIN);
        throw error;
      }
    });
  }

  /**
   * Makes the members of a group this account manages the ones of `people` who are in it: whoever
   * left or was removed no longer gets its key. Also renews it once this account has another
   * sharing key. Returns whether anything changed.
   */
  async settle(id: string, people: string[]): Promise<boolean> {
    return this.current(async () => {
      const group = await this.openNow(id);
      const { members } = group.header;
      const own = members.find((member) => member.account === this.user);
      const renew = own?.signing !== publicKey(this.identity).signing;
      const allowed = new Set([this.user, ...people]);
      const present = group.members.filter((member) => allowed.has(member));
      if (!renew && present.length === members.length) return false;
      await this.change(group, present, renew);
      return true;
    });
  }

  /** Changes a group to `members`, without those whose key is not the accepted one any more. */
  private async change(group: Group, members: string[], renew: boolean): Promise<void> {
    const people = members.filter((member) => member !== this.user);
    const keys = await Promise.all(
      people.map(async (account) => ({
        account,
        key: await this.routes.person(this.input, account),
      }))
    );
    let seats: Seat[] = [{ account: this.user, key: publicKey(this.identity), manager: true }];
    for (const { account, key } of keys) if (key) seats.push({ account, key, manager: false });
    let made: ChangedGroup | undefined;
    while (!made) {
      try {
        made = changeGroup(group, this.identity, this.key, this.trust, seats, this.access, renew);
      } catch (error) {
        const person = stranger(error);
        if (!person || !seats.some((seat) => seat.account === person)) throw error;
        seats = seats.filter((seat) => seat.account !== person);
      }
    }
    await this.routes.change(this.input, group.header.group, made.change);
    await this.keep(made);
  }
}

/** What the server says about a person who left a group. */
const LEFT = "Somebody left this group and has to ask to rejoin it.";
const REJOIN =
  "This person left the list before. They have to choose Allow in their invitation first. Then choose Check Code.";
const NO_KEY = "This account has no key for a shared list.";
const OTHER_KEY = "The sharing keys on the server are under another key of this account.";
const FORGED =
  "The sharing keys on the server are older than, or do not match, what this device knows.";

/** The account whose key a call refused. */
function stranger(error: unknown): string | undefined {
  if (!isVaultError(error, "Untrusted") && !isVaultError(error, "KeyChanged")) return undefined;
  return (error as Error & { account?: string }).account;
}

/** Runs a check of what the server said, with a message for the person when it fails. */
function guarded<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    const person = stranger(error);
    if (person) {
      throw new GroupError("Check the key of the owner of a shared list first.", person);
    }
    throw new GroupError(FORGED);
  }
}

/** True when sharing keys are out of reach for a reason that does not concern other records. */
export function isGroupProblem(error: unknown): boolean {
  return error instanceof GroupError || (error instanceof SyncError && error.status === "error");
}
