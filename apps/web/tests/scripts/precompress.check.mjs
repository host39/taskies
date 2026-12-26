import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { precompress } from "../../scripts/precompress.mjs";

test("precompresses only published assets and keeps their original bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "taskies-precompress-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "static", "wasm"), { recursive: true });
  const wasm = join(root, "static", "wasm", "domain.wasm");
  const index = join(root, "index.html");
  const outside = join(root, "not-served.txt");
  const content = Buffer.from("taskies fixture binary".repeat(150));
  for (const path of [wasm, index, outside]) await writeFile(path, content);

  await precompress(root);
  for (const path of [wasm, index]) {
    assert.deepEqual(await readFile(path), content);
    assert.deepEqual(brotliDecompressSync(await readFile(`${path}.br`)), content);
    assert.deepEqual(gunzipSync(await readFile(`${path}.gz`)), content);
  }
  await assert.rejects(readFile(`${outside}.br`), { code: "ENOENT" });

  await writeFile(index, "x");
  await precompress(root);
  await assert.rejects(readFile(`${index}.br`), { code: "ENOENT" });
  await assert.rejects(readFile(`${index}.gz`), { code: "ENOENT" });
});
