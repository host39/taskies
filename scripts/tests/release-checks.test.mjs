import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");

function fixture(t) {
  const checkout = mkdtempSync(join(tmpdir(), "taskies-release-checks-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const file = (name, body) => {
    const target = join(checkout, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  mkdirSync(join(checkout, "scripts"));
  for (const script of ["check-release-env.sh", "check-egress.mjs"]) {
    copyFileSync(join(root, "scripts", script), join(checkout, "scripts", script));
  }
  file("apps/api/.env.sample", "ENVIRONMENT=local\nAUTH_OPAQUE_KEY=disposable-local-value\n");
  for (const path of [
    "apps/web/src",
    "apps/api/src",
    "apps/mcp/src",
    "apps/copilot/src",
    "apps/dca/src",
    "apps/apk/src",
    "apps/apk/gen/android/app/src/main",
    "packages/example",
  ]) {
    mkdirSync(join(checkout, path), { recursive: true });
  }
  file("apps/web/rsbuild.config.ts", "");
  file("apps/apk/tauri.conf.json", "{}");
  file("apps/dca/tauri.conf.json", "{}");
  return {
    file,
    run: (command, ...args) =>
      spawnSync(command, args, { cwd: checkout, encoding: "utf8", timeout: 10_000 }),
  };
}

test("packaged API settings reject current and previous OPAQUE values", (t) => {
  const { file, run } = fixture(t);
  const production = "ENVIRONMENT=production\nAUTH_REGISTRATION=off\n";
  const sample = (value) => {
    file("env.sample", production + value);
    return run("bash", "scripts/check-release-env.sh", "env.sample");
  };
  assert.equal(sample("AUTH_OPAQUE_KEY=\nAUTH_OPAQUE_KEY_PREVIOUS=\n").status, 0);
  for (const name of ["AUTH_OPAQUE_KEY", "AUTH_OPAQUE_KEY_PREVIOUS"]) {
    const result = sample(`${name}=fixture-private-value\n`);
    assert.equal(result.status, 1, name);
    assert.doesNotMatch(result.stderr, /fixture-private-value/);
  }
  assert.equal(sample("# copied from local: disposable-local-value\n").status, 1);
});

for (const [manifest, dependency] of [
  ["apps/apk/gen/android/app/build.gradle.kts", 'implementation("io.sentry:sentry-android:1")'],
  ["apps/copilot/Cargo.toml", 'sentry = "1"'],
  ["packages/example/Cargo.toml", 'posthog = "1"'],
  ["packages/example/package.json", '"@sentry/core": "1"'],
]) {
  test(`the release rejects tracking dependencies in ${manifest}`, (t) => {
    const { file, run } = fixture(t);
    assert.equal(run("node", "scripts/check-egress.mjs").status, 0);
    file(manifest, `${dependency}\n`);
    const result = run("node", "scripts/check-egress.mjs");
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(manifest));
  });
}
