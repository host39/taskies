import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const extensions = new Set([".css", ".html", ".js", ".svg", ".txt", ".wasm", ".webmanifest"]);
const rootAssets = new Set([
  "index.html",
  "favicon.svg",
  "manifest.webmanifest",
  "service-worker.js",
]);

async function compress(path) {
  if (!extensions.has(extname(path))) return;
  const bytes = await readFile(path);
  const brotli = brotliCompressSync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
  });
  for (const [suffix, variant] of [
    ["br", brotli],
    ["gz", gzipSync(bytes, { level: 9 })],
  ]) {
    const sidecar = `${path}.${suffix}`;
    if (variant.length < bytes.length) await writeFile(sidecar, variant);
    else await rm(sidecar, { force: true });
  }
}

async function compressDirectory(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await compressDirectory(path);
    else if (entry.isFile()) await compress(path);
  }
}

export async function precompress(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && ["icons", "static"].includes(entry.name)) {
      await compressDirectory(path);
    } else if (entry.isFile() && rootAssets.has(entry.name)) {
      await compress(path);
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  !process.env.TASKIES_NATIVE
) {
  await precompress(process.argv[2] ?? "dist");
}
