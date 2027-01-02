import { checkSyncRecord } from "@taskies/wasm";
import { newId } from "@web/ids";
import { isRemoteInbox, KINDS, syncKey } from "@web/store/types";
import { basic, DavClient } from "@web/sync/dav";
import { digest } from "@web/sync/digest";
import { recordAccountIds } from "@web/sync/outbox";
import {
  type Adapter,
  type Fetch,
  type FileInput,
  type Files,
  type Row,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";
import { z } from "zod";

export const WEBDAV_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md#webdav";
const DOCUMENT = "taskies-sync-v1.json";
const RECOVERY = "taskies-sync-recovery.json";
const LOCK_INFO = `<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>`;
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const RETRIES = 4;
const FORMAT = "taskies/webdav/1";

const recordSchema = z.object({
  kind: z.enum(KINDS),
  id: z.string().min(1),
  seq: z.number().int().positive(),
  data: z.object({ id: z.string() }).catchall(z.unknown()).nullable(),
});

const stateSchema = z.object({
  dataset: z.uuid(),
  revision: z.number().int().nonnegative(),
});

const documentSchema = stateSchema.extend({
  format: z.literal(FORMAT),
  records: z.array(recordSchema),
});

type Document = z.infer<typeof documentSchema>;
type Stored = { document: Document; etag: string };
type RecordRow = z.infer<typeof recordSchema>;

function failure(message: string): SyncError {
  return new SyncError(message, "error", undefined, WEBDAV_HELP);
}

function folder(address: string): string {
  const url = new URL(address);
  if (url.search || url.hash || url.username || url.password) {
    throw failure("Enter a WebDAV folder URL without a query, fragment, or credentials.");
  }
  return `${url.href.replace(/\/+$/, "")}/`;
}

function client(url: string, username: string, secret: string | undefined, fetcher: Fetch) {
  if (!secret) throw new SyncError("Enter the WebDAV password to sync.", "signedOut");
  const address = folder(url);
  const transport = new DavClient(fetcher, address, basic(username, secret), {
    name: "WebDAV",
    help: WEBDAV_HELP,
    join: (base, href) => new URL(href, base).href,
    parse: (xml) => JSON.parse(xml),
    timeout: 20_000,
  });
  return { send: transport.send.bind(transport), address };
}

type Client = ReturnType<typeof client>;

function requireStatus(response: Response, action: string): void {
  if (!response.ok)
    throw failure(`The WebDAV server could not ${action} (HTTP ${response.status}).`);
}

async function read(client: Client): Promise<Stored | undefined> {
  const response = await client.send("GET", DOCUMENT);
  if (response.status === 404) return undefined;
  requireStatus(response, "read the sync file");
  const etag = response.headers.get("etag");
  if (!etag || !/^"[^"]*"$/.test(etag)) {
    throw failure(
      "WebDAV needs a strong ETag on the sync file. In a browser, the server must expose ETag."
    );
  }
  if (Number(response.headers.get("content-length")) > MAX_DOCUMENT_BYTES) {
    throw failure("The WebDAV sync file exceeds the supported size.");
  }
  try {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error();
    const document = documentSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    );
    const unique = new Set<string>();
    const revisions = new Set<number>();
    for (const row of document.records) {
      const key = syncKey("", row.kind, row.id);
      if (
        unique.has(key) ||
        revisions.has(row.seq) ||
        row.seq > document.revision ||
        (row.data && row.data.id !== row.id)
      )
        throw new Error();
      if (isRemoteInbox(row.kind, row.id, row.data)) {
        throw new Error();
      }
      if (row.data) checkSyncRecord(row.kind, row.data);
      unique.add(key);
      revisions.add(row.seq);
    }
    if (document.revision !== document.records.reduce((max, row) => Math.max(max, row.seq), 0)) {
      throw new Error();
    }
    return { document, etag };
  } catch {
    throw failure("The WebDAV sync file is damaged, too large, or uses an unsupported format.");
  }
}

async function save(
  client: Client,
  document: Document,
  lock: string,
  etag?: string,
  path = DOCUMENT
): Promise<boolean> {
  const bytes = new TextEncoder().encode(JSON.stringify(document));
  if (bytes.byteLength > MAX_DOCUMENT_BYTES)
    throw failure("The WebDAV sync file exceeds the supported size.");
  const response = await client.send("PUT", path, {
    body: bytes.buffer as ArrayBuffer,
    type: "application/json",
    headers: {
      if: `<${client.address}> (${lock})`,
      ...(path === DOCUMENT ? (etag ? { "if-match": etag } : { "if-none-match": "*" }) : {}),
    },
  });
  if (response.status === 412) return false;
  requireStatus(response, "write the sync file");
  return true;
}

async function locked<T>(client: Client, work: (token: string) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    const response = await client.send("LOCK", "", {
      depth: "infinity",
      body: LOCK_INFO,
      headers: { timeout: "Second-120" },
    });
    if (response.status === 423) {
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      continue;
    }
    requireStatus(response, "lock the sync folder");
    const value = response.headers.get("lock-token");
    const token = value?.match(/^<?([a-z][a-z0-9+.-]*:[^<>\s]+)>?$/i)?.[1];
    if (!token) {
      throw failure("WebDAV must return a Lock-Token header and expose it to the browser.");
    }
    try {
      return await work(`<${token}>`);
    } finally {
      // A lost unlock response cannot undo a committed write. The timed lock expires by itself.
      await client
        .send("UNLOCK", "", { headers: { "lock-token": `<${token}>` } })
        .catch(() => undefined);
    }
  }
  throw failure("The WebDAV folder is locked. Sync will retry.");
}

async function open(client: Client): Promise<Stored> {
  return locked(client, async (token) => {
    const stored = await read(client);
    if (stored) return stored;
    // A missing sync file with an existing recovery file is damage, not a new dataset.
    const recovery = await client.send("GET", RECOVERY);
    if (recovery.status !== 404) {
      throw failure(
        "Restore the missing WebDAV sync file from your server backup before connecting."
      );
    }
    await save(client, { format: FORMAT, dataset: newId(), revision: 0, records: [] }, token);
    const created = await read(client);
    if (!created) throw failure("The WebDAV sync file could not be created.");
    return created;
  });
}

export function sameWebdavDataset(first: unknown, second: unknown): boolean {
  const left = stateSchema.safeParse(first);
  const right = stateSchema.safeParse(second);
  return left.success && right.success && left.data.dataset === right.data.dataset;
}

export async function connectWebdav(url: string, username: string, password: string) {
  const { document } = await open(client(url, username, password, fetch));
  return { dataset: document.dataset, revision: document.revision };
}

/** Recognizes retries even if the preceding write succeeded without a response. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, ordered(item)])
    );
  }
  return value;
}

function checkLocalRecords(input: RunInput, records: RecordRow[]): void {
  const projectKinds = new Set(["projects", "sections", "tasks", "timeEntries", "attachments"]);
  const pending = new Set(
    records
      .filter(
        (row) =>
          projectKinds.has(row.kind) && !input.meta.has(syncKey(input.account.id, row.kind, row.id))
      )
      .map((row) => syncKey(input.account.id, row.kind, row.id))
  );
  if (!pending.size) return;
  const overlapping = KINDS.flatMap((kind) =>
    (input.snapshot[kind] as Row[])
      .filter((row) => pending.has(syncKey(input.account.id, kind, row.id)))
      .map((row) => [kind, row] as [typeof kind, Row])
  );
  const owners = recordAccountIds(overlapping, input.snapshot);
  if (owners.some((owner) => owner !== input.account.id)) {
    throw failure(
      "This WebDAV folder contains records already saved in another source on this device. Sync paused to preserve both copies."
    );
  }
}

function reconcile(input: RunInput, document: Document) {
  checkLocalRecords(input, document.records);
  const key = (record: Pick<RecordRow, "kind" | "id">) =>
    syncKey(input.account.id, record.kind, record.id);
  const records = new Map(document.records.map((row) => [key(row), row]));
  const output: RunOutput = { state: null, remote: {}, meta: [], done: [], warnings: [] };
  const conflicts = new Set<string>();
  const existingHome = new Set<string>();
  let revision = document.revision;
  for (const { entry, data } of input.changes) {
    const current = records.get(entry.id);
    if (entry.initializeHome && data && current) {
      existingHome.add(entry.id);
      output.done.push(entry.id);
      continue;
    }
    const base = input.meta.get(entry.id) ?? 0;
    if (JSON.stringify(ordered(current?.data ?? null)) !== JSON.stringify(ordered(data))) {
      if ((current?.seq ?? 0) !== base) {
        conflicts.add(entry.id);
        continue;
      }
      records.set(entry.id, { kind: entry.kind, id: entry.record, seq: ++revision, data });
    }
    output.done.push(entry.id);
  }
  if (conflicts.size) {
    return {
      next: document,
      output: {
        state: input.account.state,
        remote: {},
        meta: [],
        done: [],
        warnings: [
          `${conflicts.size} conflicting WebDAV changes are still saved on this device. The server versions were kept too.`,
        ],
      },
    };
  }
  for (const [id, row] of records) {
    if (existingHome.has(id) || row.seq !== input.meta.get(id)) {
      remoteRow(output.remote, row.kind, row.id, row.data);
      output.meta.push({ id, seq: row.seq });
    }
  }
  output.state = { dataset: document.dataset, revision };
  return { output, next: { ...document, revision, records: [...records.values()] } };
}

function fileName(account: FileInput["account"], id: string): string {
  const state = stateSchema.safeParse(account.state);
  if (!state.success || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
    throw failure("The WebDAV file address is invalid.");
  }
  return `taskies-file-${state.data.dataset}-${id}`;
}

export class WebdavAdapter implements Adapter {
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  async retire(input: RunInput): Promise<boolean> {
    const state = stateSchema.parse(input.account.state);
    const client = this.client(input);
    return locked(client, async (token) => {
      const current = await read(client);
      if (
        !current ||
        current.document.dataset !== state.dataset ||
        current.document.revision !== state.revision
      )
        return false;
      const { output, next } = reconcile(input, current.document);
      if (output.done.length !== input.changes.length) return false;
      return (
        (await save(client, current.document, token, undefined, RECOVERY)) &&
        (await save(client, next, token, current.etag))
      );
    });
  }

  async run(input: RunInput): Promise<RunOutput> {
    const client = this.client(input);
    const state = stateSchema.safeParse(input.account.state);
    if (!state.success) throw failure("Reconnect this WebDAV folder before syncing.");
    const verified = async () => {
      const stored = await read(client);
      if (
        !stored ||
        stored.document.dataset !== state.data.dataset ||
        stored.document.revision < state.data.revision
      ) {
        throw failure(
          "The sync file is missing, replaced, or older than this device. Restore the current file to resume sync."
        );
      }
      return stored;
    };
    const initial = await verified();
    const pull = reconcile(input, initial.document);
    if (pull.next.revision === initial.document.revision) return pull.output;
    return locked(client, async (token) => {
      const stored = await verified();
      const { output, next } = reconcile(input, stored.document);
      if (next.revision === stored.document.revision) return output;
      // Keep the last confirmed snapshot before publishing the next revision, including on
      // servers whose PUT can leave a truncated file when the connection drops.
      if (
        !(await save(client, stored.document, token, undefined, RECOVERY)) ||
        !(await save(client, next, token, stored.etag))
      ) {
        throw failure("The WebDAV file changed during sync. The local changes will retry.");
      }
      return output;
    });
  }

  private client({ account, secret }: FileInput): Client {
    return client(account.url, account.username, secret, this.fetcher);
  }

  readonly files: Files = {
    upload: async (input) => {
      const client = this.client(input);
      const path = fileName(input.account, input.attachment.id);
      const response = await client.send("PUT", path, {
        body: await input.file.arrayBuffer(),
        type: "application/octet-stream",
        headers: { "if-none-match": "*" },
      });
      if (response.status === 412) {
        if ((await digest(await this.files.download(input))) !== input.attachment.sha256)
          throw failure("A different WebDAV file already uses this attachment ID.");
      } else {
        requireStatus(response, "upload the attachment");
      }
      return true;
    },
    download: async (input) => {
      const response = await this.client(input).send(
        "GET",
        fileName(input.account, input.attachment.id)
      );
      requireStatus(response, "download the attachment");
      return response.blob();
    },
  };
}
