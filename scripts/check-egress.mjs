// Taskies talks only to the servers a person connects (docs/privacy.md). This check fails when
// app code names a host outside the list below, or when a dependency is an analytics, tracking,
// or crash reporting library. Tests and fixtures are skipped: they never ship.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

const SOURCES = [
  "apps/web/src",
  "apps/web/rsbuild.config.ts",
  "apps/api/src",
  "apps/mcp/src",
  "apps/copilot/src",
  "apps/dap/src",
  "apps/dap/tauri.conf.json",
  "apps/apk/src",
  "apps/apk/tauri.conf.json",
  "apps/apk/gen/android/app/src/main",
  "apps/ios/src",
  "apps/ios/tauri.conf.json",
  "packages",
];

const SKIP = [
  /node_modules/,
  /\/target\//,
  /\/generated\//,
  /\/pkg\//,
  /\.test\.[jt]sx?$/,
  /\/tests?\.rs$/,
  /\/tests?\//,
  /\/testing\//,
  /\/fixtures?\//,
];

const EXTENSIONS = /\.(rs|ts|tsx|mjs|js|json|kt|xml|html|css)$/;

/** Hosts app code may name, and why each one is not third-party chatter. */
const ALLOWED = [
  // This device and placeholders in docs and forms.
  { host: /^(localhost|127\.0\.0\.1|0\.0\.0\.0|(ipc|tauri)\.localhost)$/, why: "this device" },
  { host: /(^|\.)example(\.com)?$|^(bucket\.)?host$/, why: "placeholders" },
  // Identifiers that are never fetched: XML namespaces and format names.
  {
    host: /^(schemas\.android\.com|www\.w3\.org|apple\.com|calendarserver\.org|age-encryption\.org|schema\.tauri\.app)$/,
    why: "names, not requests",
  },
  // Services a person or operator chooses and connects themselves.
  {
    host: /^api\.(openai|anthropic)\.com$/,
    why: "an AI provider preset, used only once the operator chooses it",
  },
  {
    host: /^(.+\.)?s3(\.[a-z0-9-]+)?\.amazonaws\.com$|^s3\.$/,
    why: "S3 storage the operator sets",
  },
  // Links a person opens in their own browser.
  { host: /^github\.com$/, why: "links to the source and docs" },
];

/** Libraries that phone home. */
const DENIED =
  /sentry|posthog|mixpanel|amplitude|segment|datadog|bugsnag|logrocket|hotjar|google-analytics|gtag|firebase|crashlytics|newrelic|opentelemetry-otlp|appcenter|countly|plausible|matomo|umami/i;

function files(entry) {
  const full = path.join(ROOT, entry);
  if (SKIP.some((pattern) => pattern.test(`/${entry}`))) return [];
  if (statSync(full).isDirectory()) {
    return readdirSync(full).flatMap((name) => files(path.join(entry, name)));
  }
  return EXTENSIONS.test(entry) ? [entry] : [];
}

const problems = [];

for (const file of SOURCES.flatMap(files)) {
  const text = readFileSync(path.join(ROOT, file), "utf8");
  for (const match of text.matchAll(/(?:https?|wss?):\/\/([A-Za-z0-9][A-Za-z0-9.-]*)/g)) {
    const host = match[1];
    if (!ALLOWED.some((rule) => rule.host.test(host))) {
      const line = text.slice(0, match.index).split("\n").length;
      problems.push(`${file}:${line}: ${host} is not a server the person connects`);
    }
  }
}

const manifests = [
  "package.json",
  "apps/web/package.json",
  "apps/dap/package.json",
  "apps/dap/Cargo.toml",
  "apps/apk/package.json",
  "apps/apk/Cargo.toml",
  "apps/apk/gen/android/app/build.gradle.kts",
  "apps/ios/package.json",
  "apps/ios/Cargo.toml",
  "packages/native/Cargo.toml",
  "Cargo.toml",
  "apps/api/Cargo.toml",
  "apps/mcp/Cargo.toml",
];
for (const file of manifests) {
  let text;
  try {
    text = readFileSync(path.join(ROOT, file), "utf8");
  } catch {
    continue;
  }
  for (const [index, line] of text.split("\n").entries()) {
    const name =
      line.match(/^\s*"?([@\w./:-]+)"?\s*[:=(]/)?.[1] ??
      line.match(/implementation\("([^"]+)"/)?.[1];
    if (name && DENIED.test(name))
      problems.push(`${file}:${index + 1}: ${name} reports to a third party`);
  }
}

if (problems.length) {
  console.error("Third-party network use (docs/privacy.md):");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log("No third-party hosts or tracking libraries.");
