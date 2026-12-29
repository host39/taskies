// The sharing routes of one account in memory (rsauth ADR-024): its sharing key, and groups that
// only it is in.

import type { GroupState, SharingState, SharingUpdate, VaultHeader } from "@taskies/wasm/crypto";

type Signed = { header: string; signature: string };
type Change = Signed & { grants: { account: string; sealed: string }[]; wrap?: string };
type Kept = { headers: Signed[]; grant: string; past: unknown[] };

const parsed = (signed: Signed) =>
  JSON.parse(signed.header) as { group: string; epoch: number; kid: string };

function refusal(status: number, code: string): Response {
  return Response.json({ error: code, code }, { status });
}

export class FakeSharing {
  /** The account's id. */
  readonly user = "01890a5d-ac96-774b-bcce-b302099a8057";
  state: SharingState | undefined;
  groups = new Map<string, Kept>();

  /** Stores a sharing key over the revision it names. */
  save({ proof: _, ...next }: SharingUpdate, vault: VaultHeader): Response | undefined {
    if (next.kid !== vault.kid || next.revision !== (this.state?.revision ?? 0)) {
      return refusal(409, "SHARING_CONFLICT");
    }
    this.state = { ...next, revision: next.revision + 1 };
    return undefined;
  }

  /** Stores a group as its manager changed it. */
  keep(change: Change): Response {
    const { group, epoch, kid } = parsed(change);
    const held = this.groups.get(group);
    if (epoch !== (held?.headers.length ?? 0) + 1) return refusal(409, "SHARING_CONFLICT");
    const last = held?.headers.at(-1);
    const past = [...(held?.past ?? [])];
    if (last && change.wrap) {
      past.push({ kid: parsed(last).kid, nextKid: kid, wrap: change.wrap });
    }
    this.groups.set(group, {
      headers: [...(held?.headers ?? []), { header: change.header, signature: change.signature }],
      grant: change.grants[0]?.sealed ?? held?.grant ?? "",
      past,
    });
    return new Response(null, { status: 204 });
  }

  kid(id: string): string | undefined {
    const current = this.groups.get(id)?.headers.at(-1);
    return current && parsed(current).kid;
  }

  /** What the server answers for a group, from epoch `from` on. */
  group(id: string, from = 1): GroupState | undefined {
    const held = this.groups.get(id);
    const headers = held?.headers.filter((signed) => parsed(signed).epoch >= from);
    return held && { ...held, headers, members: [this.user] };
  }

  answer(url: URL, method: string, body: unknown, vault?: VaultHeader): Response {
    const path = url.pathname.replace("/api/auth/sharing", "");
    if (path === "" && method === "GET") {
      return this.state ? Response.json({ data: this.state }) : refusal(404, "SHARING_MISSING");
    }
    if (path === "" && vault) {
      return this.save(body as SharingUpdate, vault) ?? Response.json({ data: this.state });
    }
    const id = path.split("/")[2];
    if (method === "POST" || method === "PUT") return this.keep(body as Change);
    if (method === "DELETE" && id) {
      this.groups.delete(id);
      return new Response(null, { status: 204 });
    }
    if (id) {
      const from = url.searchParams.get("from");
      const data = this.group(id, from ? Number(from) : undefined);
      return data ? Response.json({ data }) : refusal(404, "GROUP_NOT_FOUND");
    }
    const items = [...this.groups].map(([group, { headers }]) => ({
      id: group,
      epoch: headers.length,
      manager: true,
      accepted: true,
    }));
    return Response.json({ items });
  }
}
