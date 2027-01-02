import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2] ?? "dist";
const maxBytes = 16_000_000;
const maxTransfer = 4_700_000;
const worker = await readFile(join(root, "service-worker.js"), "utf8");
const manifest = /^const \{ version, entries, files[^}]+\} = (\{[^\n]+\});$/m.exec(worker)?.[1];
if (!manifest) throw new Error("Missing the generated service worker's asset list.");
const { files, publicFiles } = JSON.parse(manifest);
const assets = new Set(["index.html", ...[...files, ...publicFiles].map((name) => name.slice(1))]);
let raw = 0;
let compressed = 0;
for (const name of assets) {
  const file = join(root, name);
  const bytes = (await stat(file)).size;
  raw += bytes;
  compressed += await stat(`${file}.gz`).then(
    ({ size }) => size,
    () => bytes
  );
}
console.log(
  `Offline preparation: ${assets.size} files, ${raw} bytes on disk, ${compressed} gzip transfer bytes.`
);

if (raw > maxBytes || compressed > maxTransfer) {
  throw new Error("Offline preparation exceeds the 16 MB storage or 4.7 MB gzip budget.");
}
