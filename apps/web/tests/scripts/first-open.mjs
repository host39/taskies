// Measure the page that opens in a fresh profile. The service worker's separate
// requests to prepare the rest of the app for offline use do not block this screen.
import assert from "node:assert/strict";
import { check, withPage } from "#web-test/support/browser";

const origin = new URL(process.argv[2]);
assert.equal(origin.hostname, "127.0.0.1");

await withPage(async ({ page, send }) => {
  await send("Page.navigate", { url: origin.href });
  await check("the task screen", () =>
    page(
      `document.readyState === "complete" && Boolean(document.querySelector("main#main button"))`
    )
  );
  const entries = await page(`[
    ...performance.getEntriesByType("navigation"),
    ...performance.getEntriesByType("resource")
  ].map(entry => ({ path: new URL(entry.name).pathname, bytes: entry.transferSize }))`);
  for (const suffix of ["/", ".js", ".css", ".wasm"]) {
    assert(
      entries.some(({ path, bytes }) => path.endsWith(suffix) && bytes > 0),
      `Missing first-open transfer for ${suffix}`
    );
  }
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  process.stdout.write(`Taskies first open transferred ${bytes} bytes.\n`);
  assert(bytes < 1_300_000, "First open must transfer less than 1.3 MB");
});
