// Build a disposable device-only account for the instrumentation APK. Use the same
// bindings as the installed web app, without putting test keys in the app's assets.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import init, {
  createVault,
  DeviceKey,
  FileOpener,
  FileSealer,
  fileHeaderBytes,
  ListKeys,
  newKeys,
  olderKeys,
  openRecord,
  sealRecord,
  standing,
} from "../../../packages/wasm/pkg/taskies_crypto_wasm.js";

const directory = process.argv[2];
const module = new URL("../../../packages/wasm/pkg/taskies_crypto_wasm_bg.wasm", import.meta.url);
await init({ module_or_path: await readFile(module) });

const account = crypto.randomUUID();
const server = new DeviceKey();
const initial = createVault(account, server.publicKey(), 1);
server.free();

// The API accepts a sharing update at the previous revision and returns the next one.
function stored({ proof: _, revision, ...state }) {
  return { ...state, revision: revision + 1 };
}
const { sharing, serverKey: _, ...first } = initial.vault;
const { replacement } = newKeys(crypto.randomUUID());
const lists = ListKeys.open(initial.keys, account, "server", stored(sharing), 0);
let rotated;
try {
  rotated = lists.enableEndToEnd({ ...first, epoch: 1 }, replacement, null);
} finally {
  lists.free();
}
const { header, rotation } = rotated;
const keys = replacement.keys;
const state = stored(rotation.sharing);
const retired = [
  {
    kid: first.kid,
    epoch: 1,
    nextKid: header.kid,
    seal: rotation.retiredSeal,
    wrap: rotation.retiredWrap,
    retiredAt: new Date(0).toISOString(),
  },
];
assert.equal(olderKeys(keys, retired)[0].kid, first.kid);
const status = standing(keys, null, header, retired);
assert.equal(status.standing, "ready");
assert.equal(status.memory.access, "end_to_end");
const groupPage = {
  history: crypto.randomUUID(),
  kid: header.kid,
  position: 0,
  revision: state.revision,
  more: false,
  groups: [],
  gone: [],
};
const reopened = ListKeys.open(keys, account, "end_to_end", state, 0);
try {
  assert.equal(reopened.revision(), state.revision);
  assert.equal(new URLSearchParams(reopened.begin()).get("since"), "0");
  assert.equal(reopened.add(groupPage), undefined);
  assert.deepEqual(reopened.apply(), []);
  assert.deepEqual(reopened.retry([]), []);
} finally {
  reopened.free();
}

function sealed(kind, data) {
  const envelope = sealRecord(keys, kind, data.id, data);
  assert.deepEqual(openRecord(keys, kind, data.id, envelope), data);
  return envelope;
}

const common = { parentId: null, order: 0, createdAt: 1000, updatedAt: 1000 };
const garden = sealed("projects", {
  ...common,
  id: "garden",
  name: "Garden",
  color: "",
  inbox: false,
});
const water = sealed("tasks", {
  ...common,
  id: "water",
  projectId: "garden",
  sectionId: null,
  title: "Water the plants",
  notes: "",
  due: null,
  start: null,
  recurrence: null,
  priority: 4,
  labels: [],
  completedAt: null,
});

const attachmentId = "encrypted-preview-file";
const text = `Fresh remote attachment fixture ${account}`;
const bytes = Buffer.from(text);
const attachment = sealed("attachments", {
  id: attachmentId,
  taskId: "water",
  name: "Encrypted Fixture.txt",
  mimeType: "text/plain",
  size: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  createdAt: 1000,
  updatedAt: 1000,
});
const sealer = new FileSealer(keys, attachmentId);
let file;
try {
  file = Buffer.concat([sealer.header(), sealer.seal(bytes, true)]);
} finally {
  sealer.free();
}
const headerBytes = fileHeaderBytes();
const opener = new FileOpener(keys, attachmentId, file.subarray(0, headerBytes), file.length);
try {
  assert.equal(opener.chunks(), 1);
  assert.deepEqual(Buffer.from(opener.open(0, file.subarray(headerBytes))), bytes);
  assert.equal(file.includes(bytes), false);
} finally {
  opener.free();
}

await mkdir(directory, { recursive: true });
await writeFile(
  join(directory, "sync-worker.json"),
  JSON.stringify({
    account,
    keys,
    header,
    retired,
    sharing: state,
    groupPage,
    garden,
    water,
    preview: { attachment, file: file.toString("base64"), text },
  })
);
