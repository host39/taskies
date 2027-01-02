import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const budget = 420_000;
const root = process.argv[2] ?? "dist";
const html = await readFile(join(root, "index.html"), "utf8");
const entries = new Set(
  Array.from(html.matchAll(/<script\b[^>]*\bsrc="(\/static\/js\/[^"]+\.js)"[^>]*>/g), (match) =>
    match[1].slice(1)
  )
);
if (!entries.size) throw new Error("The generated page has no initial JavaScript assets.");

let bytes = 0;
for (const name of entries) {
  const script = await readFile(join(root, name));
  if (script.includes("anthropic-version")) {
    throw new Error(`The Anthropic SDK is part of the initial script ${name}.`);
  }
  bytes += gzipSync(script, { level: 9 }).length;
}

console.log(`Initial JavaScript: ${bytes} gzip bytes (limit: ${budget}).`);
if (bytes > budget) throw new Error("Initial JavaScript exceeds the first-load budget.");
