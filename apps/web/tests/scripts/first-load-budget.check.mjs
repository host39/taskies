import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("../../scripts/check-first-load.mjs", import.meta.url));

function budget(t, script) {
  const site = mkdtempSync(join(tmpdir(), "taskies-first-load-"));
  t.after(() => rmSync(site, { recursive: true, force: true }));
  mkdirSync(join(site, "static/js"), { recursive: true });
  writeFileSync(join(site, "index.html"), '<script src="/static/js/entry.js"></script>');
  writeFileSync(join(site, "static/js/entry.js"), script);
  writeFileSync(join(site, "static/js/optional.js"), '"anthropic-version"');
  return spawnSync(process.execPath, [check, site], { encoding: "utf8" });
}

test("checks only scripts referenced by the initial page", (t) => {
  const result = budget(t, "console.log('hello');");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Initial JavaScript: \d+ gzip bytes/);
});

test("rejects initial scripts above the budget", (t) => {
  const result = budget(t, randomBytes(450_000).toString("base64"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exceeds the first-load budget/);
});

test("rejects the Anthropic SDK in an initial script", (t) => {
  const result = budget(t, '"anthropic-version"');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Anthropic SDK is part of the initial script/);
});
