import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { createChallenge, pbkdf2, verifySolution } from "altcha/lib";
import { check, withPage } from "#web-test/support/browser";

const dist = new URL("../../../dist/", import.meta.url);
const secret = "Taskies disposable Copilot CAPTCHA fixture";
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
};
let requests = 0;
const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Cache-Control", "no-store");
    if (pathname === "/api/auth/email/captcha") {
      assert.equal(request.method, "GET");
      requests += 1;
      const challenge = await createChallenge({
        algorithm: "PBKDF2/SHA-256",
        cost: 50,
        counter: 1,
        deriveKey: pbkdf2.deriveKey,
        expiresAt: new Date(Date.now() + 60_000),
        hmacSignatureSecret: secret,
        keyLength: 32,
        keyPrefixLength: 1,
      });
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(challenge));
      return;
    }
    const asset = new URL(pathname === "/auth/captcha" ? "index.html" : pathname.slice(1), dist);
    if (!asset.href.startsWith(dist.href)) throw new Error("Outside the web fixture");
    const content = await readFile(asset);
    response
      .writeHead(200, {
        "Content-Type": types[extname(asset.pathname)] ?? "application/octet-stream",
      })
      .end(content);
  } catch {
    response.writeHead(404).end();
  }
});

await readFile(new URL("index.html", dist));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  await withPage(async ({ page, send }) => {
    const address = `${origin}/auth/captcha`;
    const verify = `[...document.querySelectorAll('button')].find(
      button => button.textContent.trim() === 'Verify'
    )`;
    const proof = "document.querySelector('textarea[readonly]')?.value";
    await send("Page.navigate", { url: address });
    await check("verification form", () => page(`Boolean(${verify})`));
    assert.equal(requests, 0);
    assert.equal(await page("document.querySelector('input[type=url]').value"), origin);
    await page(`${verify}.click()`);
    await check("browser proof", () => page(`Boolean(${proof})`));
    assert.equal(requests, 1);
    const payload = await page(proof);
    const { challenge, solution } = JSON.parse(Buffer.from(payload, "base64").toString());
    const result = await verifySolution({
      challenge,
      solution,
      deriveKey: pbkdf2.deriveKey,
      hmacSignatureSecret: secret,
    });
    assert.equal(result.verified, true);
    assert.equal(await page("location.href"), address);
    assert.equal(
      await page(`
      [localStorage, sessionStorage].some(storage =>
        Object.values(storage).some(value => value.includes(${JSON.stringify(payload)}))
      )
    `),
      false
    );
    await send("Page.reload");
    await check("reset verification form", () => page(`Boolean(${verify})`));
    assert.equal(await page(`Boolean(${proof})`), false);
    assert.equal(requests, 1);
  });
} finally {
  server.closeAllConnections();
  server.close();
}
