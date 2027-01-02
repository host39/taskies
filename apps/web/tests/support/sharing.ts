// The sharing routes of one account in memory (rsauth ADR-024): its sharing key, and groups that
// only it is in.

import { createHash } from "node:crypto";
import type {
  SharingChangesRequest,
  SharingGroup,
  SharingGroupChange,
  SharingPage,
  SharingPastKey,
  SharingPeopleRequest,
  SharingPublicKey,
  VaultOwnSlot,
} from "@rsauth/contracts";
import { apiRoutes, type CleanListKeysRequest } from "@taskies/contracts";
import type { SharingState, SharingUpdate, VaultHeader } from "@taskies/wasm/crypto";
import { USER } from "@test/vault";

type Signed = { header: string; signature: string };
type Positioned<T> = { value: T; position: number };
type BatchGroup = {
  position: number;
  joined: number;
  own: SharingGroup["own"];
  headers: Positioned<Signed>[];
  past: Positioned<SharingPastKey>[];
  grants: Map<string, string>;
  slot: string | undefined;
};
type Member = { account: string; fingerprint: string; signing: string; inherited: boolean };

const parsed = (signed: Signed) =>
  JSON.parse(signed.header) as { group: string; epoch: number; kid: string; members: Member[] };

const PAGE_SIZE = 500;

function fingerprint(account: string, key: SharingPublicKey): string {
  const hash = createHash("sha256");
  for (const field of [key.scheme, account, key.encryption, key.signing]) {
    const bytes = Buffer.from(field);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    hash.update(size).update(bytes);
  }
  return hash.digest("base64url");
}

function refusal(status: number, code: string): Response {
  return Response.json({ error: code, code }, { status });
}

export class FakeSharing {
  state: SharingState | undefined;
  people = new Map<string, { publicKey: SharingPublicKey; open: boolean }>();
  history = crypto.randomUUID();
  position = 0;
  private batched = new Map<string, BatchGroup>();
  private gone = new Map<string, number>();

  constructor(readonly user = USER) {}

  member(user: string, sharing: SharingUpdate, vault: VaultHeader): FakeSharing {
    const member = new FakeSharing(user);
    member.history = this.history;
    member.position = this.position;
    member.batched = new Map([...this.batched].filter(([, group]) => group.grants.has(user)));
    if (this.state) member.people.set(this.user, { publicKey: this.state.publicKey, open: true });
    const failure = member.save(sharing, vault);
    if (failure) throw new Error("Could not set up the member's sharing state");
    return member;
  }

  /** Stores a sharing key over the revision it names. */
  save(
    { proof: _, ...next }: SharingUpdate,
    vault: VaultHeader,
    own?: VaultOwnSlot[]
  ): Response | undefined {
    if (next.kid !== vault.kid || next.revision !== (this.state?.revision ?? 0)) {
      return refusal(409, "SHARING_CONFLICT");
    }
    const privateGroups = [...this.batched.entries()].filter(([, group]) => group.own);
    const carried = new Map(own?.map(({ id, ...slot }) => [id, slot]));
    const replacing = this.state && next.kid !== this.state.kid;
    if (
      replacing &&
      (carried.size !== privateGroups.length ||
        privateGroups.some(([id, { own: slot }]) => {
          const nextSlot = carried.get(id);
          return !nextSlot || nextSlot.kid !== slot?.kid || nextSlot.parent !== slot?.parent;
        }))
    ) {
      return refusal(409, "SHARING_CONFLICT");
    }
    if (
      this.batched.size &&
      (replacing || next.publicKey.signing !== this.state?.publicKey.signing)
    ) {
      const position = ++this.position;
      for (const [id, group] of this.batched) {
        group.position = position;
        group.own = carried.get(id) ?? group.own;
      }
    }
    this.state = { ...next, revision: next.revision + 1 };
    return undefined;
  }

  kid(id: string): string | undefined {
    const group = this.batched.get(id);
    const current = group?.headers.at(-1)?.value;
    return group?.own?.kid ?? (current && parsed(current).kid);
  }

  updatePerson(account: string, publicKey: SharingPublicKey, open = false): void {
    this.people.set(account, { publicKey, open });
    const position = ++this.position;
    for (const group of this.batched.values()) {
      const header = group.headers.at(-1)?.value;
      if (header && parsed(header).members.some((member) => member.account === account)) {
        group.position = position;
      }
    }
  }

  reset(): void {
    this.state = undefined;
    if (!this.batched.size) return;
    const position = ++this.position;
    for (const id of this.batched.keys()) this.gone.set(id, position);
    this.batched.clear();
  }

  private changes(
    { groups = [], delete: removed = [], trust }: SharingChangesRequest,
    envelope = true
  ): Response {
    const state = this.state;
    if (!state) return refusal(404, "VAULT_MISSING");
    if (trust && trust.revision !== state.revision) return refusal(409, "SHARING_CONFLICT");

    const next = new Map(this.batched);
    const position = this.position + 1;
    for (const change of groups) {
      const group = this.apply(change, next.get(change.id), position);
      if (!group) return refusal(409, "SHARING_CONFLICT");
      next.set(change.id, group);
    }
    for (const id of removed) {
      if (!next.get(id)?.own) return refusal(409, "SHARING_CONFLICT");
      next.delete(id);
    }
    this.batched = next;
    this.position = position;
    for (const id of removed) this.gone.set(id, position);
    for (const { id } of groups) this.gone.delete(id);

    const data = { history: this.history, position };
    if (!trust) return Response.json(envelope ? { data } : data);
    const revision = state.revision + 1;
    this.state = { ...state, revision, trust: trust.sealed };
    const changed = { ...data, revision };
    return Response.json(envelope ? { data: changed } : changed);
  }

  private matches(id: string, headers: Signed[], last?: Signed): boolean {
    const epoch = last ? parsed(last).epoch : 0;
    return headers.every((header, index) => {
      const next = parsed(header);
      return next.group === id && next.epoch === epoch + index + 1;
    });
  }

  private apply(
    change: SharingGroupChange,
    former: BatchGroup | undefined,
    position: number
  ): BatchGroup | undefined {
    if (change.new === Boolean(former)) return undefined;
    const { headers = [], grants, past, own, slot } = change;
    const held = former?.headers ?? [];
    if (!this.matches(change.id, headers, held.at(-1)?.value)) return undefined;
    const current = headers.at(-1);
    const kid = own?.kid ?? (current && parsed(current).kid);
    const older = [...(former?.past ?? [])];
    if (past && kid) older.push({ value: { ...past, nextKid: kid }, position });
    const nextGrants = new Map(former?.grants);
    for (const { account, sealed } of grants ?? []) nextGrants.set(account, sealed);
    if (current) {
      const members = new Set(parsed(current).members.map(({ account }) => account));
      for (const account of nextGrants.keys())
        if (!members.has(account)) nextGrants.delete(account);
    }
    return {
      position,
      joined: former?.joined ?? position,
      own: current ? undefined : (own ?? former?.own),
      headers: [...held, ...headers.map((value) => ({ value, position }))],
      past: older,
      grants: nextGrants,
      slot: slot ?? former?.slot,
    };
  }

  private entry(
    id: string,
    group: BatchGroup,
    vault?: VaultHeader,
    from = 0,
    after = 0
  ): SharingGroup {
    const header = group.headers.at(-1)?.value;
    const members = header ? parsed(header).members : [];
    return {
      id,
      own: group.own,
      headers: group.headers
        .map(({ value }) => value)
        .filter((signed) => parsed(signed).epoch >= from),
      past: group.past.filter(({ position }) => position > after).map(({ value }) => value),
      grant: group.grants.get(this.user),
      slot: group.slot,
      accepted: true,
      members: members
        .filter(({ inherited }) => !inherited)
        .map(({ account, fingerprint: previous, signing }) => {
          const self = account === this.user;
          const peer = this.people.get(account);
          const current = self ? this.state?.publicKey : peer?.publicKey;
          return {
            account,
            fingerprint: current ? fingerprint(account, current) : previous,
            signing: current?.signing ?? signing,
            vouch: current?.vouch,
            accepted: self,
            open: self
              ? (vault?.slots.some(({ kind }) => kind === "server") ?? false)
              : (peer?.open ?? false),
          };
        }),
    };
  }

  private page(query: URLSearchParams, vault?: VaultHeader): SharingPage | undefined {
    if (!this.state) return undefined;
    const since = Number(query.get("since"));
    const start = Math.max(since, Number(query.get("after")));
    const seen = query.has("seen") ? Number(query.get("seen")) : undefined;
    const changed = [...this.batched]
      .filter(([, group]) => group.position > start)
      .sort(([, a], [, b]) => a.position - b.position);
    const bound = changed.at(PAGE_SIZE - 1)?.[1].position;
    const more = bound !== undefined && changed.some(([, group]) => group.position > bound);
    const position = more ? bound : this.position;
    const groups = changed
      .filter(([, group]) => group.position <= position)
      .map(([id, group]) => {
        const newest = group.headers.at(-1)?.value;
        const known =
          seen === undefined ? undefined : group.headers.filter((h) => h.position <= seen).at(-1);
        const first = known?.value ?? newest;
        return this.entry(
          id,
          group,
          vault,
          first ? parsed(first).epoch : 0,
          group.joined <= since ? since : 0
        );
      });
    const gone = [...this.gone]
      .filter(([, left]) => left > start && left <= position)
      .map(([id]) => id);

    const { kid, revision } = this.state;
    return { history: this.history, kid, position, revision, more, groups, gone };
  }

  answer(url: URL, method: string, body: unknown, vault?: VaultHeader): Response {
    if (url.pathname === apiRoutes.listKeys && method === "POST") {
      return this.changes((body as { keys: SharingChangesRequest }).keys);
    }
    if (url.pathname === apiRoutes.cleanListKeys && method === "POST") {
      const { keys } = body as CleanListKeysRequest;
      return this.changes(keys as SharingChangesRequest, false);
    }
    const path = url.pathname.replace("/api/auth/sharing", "");
    if (path === "" && method === "GET") {
      return this.state ? Response.json({ data: this.state }) : refusal(404, "VAULT_MISSING");
    }
    if (path === "" && vault) {
      return this.save(body as SharingUpdate, vault) ?? Response.json({ data: this.state });
    }
    if (path === "/people" && method === "POST") {
      return this.personAnswer(body as SharingPeopleRequest);
    }
    const [, route, id, action] = path.split("/");
    if (route !== "groups") return refusal(404, "ENTITY_NOT_FOUND");
    if (method === "POST" && action === "accept" && this.batched.has(id)) {
      return new Response(null, { status: 204 });
    }
    if (method !== "GET") return refusal(404, "ENTITY_NOT_FOUND");
    return this.groupAnswer(url, id, vault);
  }

  private personAnswer({ accounts }: SharingPeopleRequest): Response {
    const items = [...new Set(accounts)].sort().flatMap((account) => {
      const publicKey =
        account === this.user ? this.state?.publicKey : this.people.get(account)?.publicKey;
      return publicKey ? [{ account, publicKey }] : [];
    });
    return Response.json({ items, total: items.length });
  }

  private groupAnswer(url: URL, id?: string, vault?: VaultHeader): Response {
    if (!id) {
      const data = this.page(url.searchParams, vault);
      return data ? Response.json({ data }) : refusal(404, "VAULT_MISSING");
    }
    const group = this.batched.get(id);
    if (!group) return refusal(404, "ENTITY_NOT_FOUND");
    const from = Number(url.searchParams.get("from"));
    return Response.json({ data: this.entry(id, group, vault, from) });
  }
}
