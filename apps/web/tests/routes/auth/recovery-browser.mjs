// Exercise the built recovery page against a loopback observer. The fixture stops at the reset
// request. Provider enrollment and session behavior are covered by the API tests.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { createChallenge, pbkdf2, verifySolution } from "altcha/lib";
import { check, withPage } from "../../support/browser.mjs";

const dist = new URL("../../../dist/", import.meta.url);
const token = "disposable-browser-recovery-proof";
const password = "disposable browser fixture password";
const reset = "/api/auth/password/reset";
const requests = [];
const setupRequests = [];
const captchaSecret = "taskies disposable browser captcha fixture";
const emailed = [];
let captchaEnabled = false;
let captchaResponse = "normal";
const passwordForm = `document.querySelector('form[aria-label="Choose a New Password"]')`;
let setup = "enabled";
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Cache-Control", "no-store");
    if (pathname === "/api/auth/setup" && request.method === "GET") {
      return replySetup(request, response);
    }
    if (pathname === "/api/auth/email/captcha") {
      return replyCaptcha(request, response);
    }
    if (pathname === "/api/auth/password/forgot" && request.method === "POST") {
      return replyRecovery(request, response);
    }
    if (pathname === reset && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Recovery fixture stops after its first request." }));
      return;
    }
    if (pathname === "/fixture") {
      response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>");
      return;
    }
    const path =
      pathname === "/auth/recover" || pathname === "/settings/accounts"
        ? "index.html"
        : pathname.slice(1);
    const asset = new URL(path, dist);
    if (!asset.href.startsWith(dist.href)) throw new Error("Outside the web fixture");
    const body = await readFile(asset);
    response.writeHead(200, { "Content-Type": types[extname(path)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});

function replySetup(request, response) {
  setupRequests.push(request.url);
  if (setup === "unavailable") {
    response.writeHead(503).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json" }).end(
    JSON.stringify({
      data: {
        needsSetup: false,
        passwordMinLength: 15,
        registration: "off",
        methods: ["password"],
        passwordRecovery: setup === "enabled",
        emailCaptcha: captchaEnabled,
        accessTokenChoice: false,
        endToEndByDefault: false,
        administratorMfaReset: false,
        administratorPasswordEnrollment: false,
      },
    })
  );
  return;
}

async function replyCaptcha(request, response) {
  assert.equal(request.method, "GET");
  assert.equal(captchaEnabled, true);
  if (captchaResponse === "unavailable") {
    response
      .writeHead(503, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "The security check is temporarily unavailable." }));
    return;
  }
  const challenge = await createChallenge({
    algorithm: "PBKDF2/SHA-256",
    cost: 50,
    counter: 1,
    deriveKey: pbkdf2.deriveKey,
    expiresAt: new Date(Date.now() + 60_000),
    hmacSignatureSecret: captchaSecret,
    keyLength: 32,
    keyPrefixLength: 1,
  });
  if (captchaResponse === "excessive") challenge.parameters.cost = 10_000;
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(challenge));
}

async function replyRecovery(request, response) {
  if (!(await recordEmail(request))) {
    response
      .writeHead(400, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "The security check failed.", code: "INVALID_CAPTCHA" }));
    return;
  }
  response.writeHead(202, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ data: { expiresInSecs: 60, request: "fixture-mail-request" } }));
  return;
}

async function recordEmail(request) {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const { email, captcha } = JSON.parse(raw);
  if (captchaEnabled) {
    const { challenge, solution } = JSON.parse(Buffer.from(captcha, "base64").toString());
    const result = await verifySolution({
      challenge,
      solution,
      deriveKey: pbkdf2.deriveKey,
      hmacSignatureSecret: captchaSecret,
    });
    if (!result.verified) return false;
  }
  emailed.push({ email, checked: Boolean(captcha) });
  return true;
}

// Fail on a missing build before starting the browser.
await readFile(new URL("index.html", dist));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  await withPage(verify);
  await withPage(verifyResize);
  await withPage(verifyCaptcha);
  await withPage(verifySetupModes);
  await withPage(verifyForeignSender);
} finally {
  server.closeAllConnections();
  server.close();
}

async function saveScreen(send, name) {
  const output = process.env.TASKIES_RECOVERY_SCREEN_DIR;
  if (!output) return;
  await mkdir(output, { recursive: true });
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(output, `${name}.png`), Buffer.from(data, "base64"));
}

function link(sender) {
  const url = new URL("/auth/recover", origin);
  url.searchParams.set("server", sender);
  url.hash = new URLSearchParams({ token });
  return url.href;
}

async function alert(page, message) {
  await check(message, () =>
    page(
      `document.querySelector('[role="alert"]')?.textContent.includes(${JSON.stringify(message)})`
    )
  );
  assert.equal(await page(`Boolean(${passwordForm})`), false);
  assert.equal(await page("location.href"), `${origin}/auth/recover`);
}

function button(label) {
  return `[...document.querySelectorAll('button')].find(
    button => button.textContent.trim() === ${JSON.stringify(label)}
  )`;
}

async function click(page, label) {
  const control = button(label);
  await check(label, () => page(`Boolean((${control})?.matches(':enabled'))`));
  await page(`${control}.click()`);
}

async function type(page, send, selector, text) {
  const field = `document.querySelector(${JSON.stringify(selector)})`;
  await check(selector, () => page(`Boolean(${field})`));
  assert(await page(`${field}.focus(); document.activeElement === ${field}`));
  await send("Input.insertText", { text });
}

async function openAccount(page, send) {
  await send("Page.navigate", { url: `${origin}/settings/accounts?add=taskies` });
  await type(page, send, 'input[type="url"]', origin);
  await click(page, "Next");
}

async function verifyCaptcha({ page, send }) {
  captchaEnabled = true;
  try {
    await openAccount(page, send);
    await click(page, "Forgot password?");
    await type(page, send, 'input[autocomplete="email"]', "captcha-fixture@example.test");
    const sent = emailed.length;
    captchaResponse = "unavailable";
    await click(page, "Send Recovery Email");
    await check("the CAPTCHA error is shown", () =>
      page(
        `document.querySelector('[role="alert"]')?.textContent.includes('temporarily unavailable')`
      )
    );
    assert.equal(emailed.length, sent);
    captchaResponse = "excessive";
    await click(page, "Send Recovery Email");
    await check("an out-of-bounds challenge is rejected", () =>
      page(
        `document.querySelector('[role="alert"]')?.textContent.includes('does not look like a Taskies server')`
      )
    );
    assert.equal(emailed.length, sent);
    captchaResponse = "normal";
    await click(page, "Send Recovery Email");
    await check("recovery advances after a verified CAPTCHA", () =>
      page(`Boolean(document.querySelector('input[autocomplete="one-time-code"]'))`)
    );
    assert.deepEqual(emailed.at(-1), { email: "captcha-fixture@example.test", checked: true });
    assert.equal(
      await page(`JSON.stringify(localStorage).includes("fixture-mail-request")`),
      false
    );
    process.stdout.write(
      "Recovery completed the server's security check before asking for mail.\n"
    );
  } finally {
    captchaEnabled = false;
    captchaResponse = "normal";
  }
}

async function verifySetupModes({ page, send }) {
  const before = setupRequests.length;
  const resets = requests.length;
  setup = "disabled";
  try {
    await send("Page.navigate", { url: link(origin) });
    await alert(page, "Password recovery is unavailable on this server.");
    assert.equal(
      await page(`document.querySelector('a[href="/settings/accounts"]')?.textContent.trim()`),
      "Go to settings"
    );

    setup = "unavailable";
    await send("Page.navigate", { url: link(origin) });
    await alert(page, "Could not check password recovery on this server.");
    setup = "enabled";
    await click(page, "Try Again");
    await check("the password form after retry", () => page(`Boolean(${passwordForm})`));

    const checks = setupRequests.slice(before);
    assert.equal(checks.length, 3);
    assert(
      checks.every((url) => url === "/api/auth/setup"),
      "Setup must not receive the proof"
    );
    assert.equal(requests.length, resets, "Checking availability must not redeem the proof");
    assert(
      await page(`![localStorage, sessionStorage].some(storage =>
        JSON.stringify(storage).includes(${JSON.stringify(token)}))`),
      "The recovery proof must stay out of browser storage"
    );

    setup = "disabled";
    await openAccount(page, send);
    await check("the password sign-in form", () =>
      page(`Boolean(document.querySelector('input[autocomplete="current-password"]'))`)
    );
    assert.equal(await page(`Boolean(${button("Forgot password?")})`), false);
    process.stdout.write("Recovery honors disabled mail and retries an unavailable setup check.\n");
  } finally {
    setup = "enabled";
  }
}

async function verifyForeignSender({ page, send }) {
  let observed = 0;
  const other = createServer((_request, reply) => {
    observed++;
    reply.writeHead(403).end();
  });
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  const before = setupRequests.length;
  const resets = requests.length;
  const foreign = `http://127.0.0.1:${other.address().port}`;
  try {
    await send("Page.navigate", { url: link(foreign) });
    await alert(page, "This browser did not ask for this link");

    const waiting = {
      server: origin,
      email: "fixture@example.test",
      expiresAt: Date.now() + 60_000,
    };
    await page(
      `localStorage.setItem("taskies.password-recovery", ${JSON.stringify(JSON.stringify(waiting))})`
    );
    await send("Page.navigate", { url: link(foreign) });
    await alert(page, "This link is for a different server.");

    assert.equal(observed, 0, "A foreign sender must never become a request destination");
    assert.equal(setupRequests.length, before, "A mismatched link must not start a setup check");
    assert.equal(requests.length, resets, "A mismatched link must never redeem its proof");
    process.stdout.write("Mismatched recovery links left both loopback servers untouched.\n");
  } finally {
    other.closeAllConnections();
    other.close();
  }
}

async function verifyResize({ page, send }) {
  const width = (width) =>
    send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  await width(1280);
  await openAccount(page, send);
  await click(page, "Forgot password?");
  const address = "resize@example.test";
  const field = 'input[type="email"]';
  await type(page, send, field, address);
  const value = `document.querySelector(${JSON.stringify(field)})?.value`;
  assert.equal(await page(value), address);
  for (const viewport of [390, 1280]) {
    await width(viewport);
    const wide = viewport > 767;
    await check("the unobstructed recovery form in the updated layout", () =>
      page(`(() => {
        const drawer = document.getElementById("sidebar");
        return Boolean(document.querySelector(".settings-panes")) === ${wide} &&
          drawer?.inert === ${!wide} && (${wide} || drawer.getBoundingClientRect().right <= 0);
      })()`)
    );
    assert.equal(await page(value), address, "Resizing must preserve the recovery form");
    await saveScreen(send, `recover-${viewport}`);
  }

  await click(page, "Send Recovery Email");
  await check("focus moves to the email-code heading", () =>
    page(`document.activeElement?.matches("h3") &&
      document.activeElement?.textContent.trim() === "Check Your Email"`)
  );
  await saveScreen(send, "check-your-email");
  const back = button("Back to Sign In");
  assert(await page(`(${back}).focus(); document.activeElement === (${back})`));
  const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" });
  await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
  await check("the password sign-in form after pressing Enter", () =>
    page(`Boolean(document.querySelector('input[autocomplete="current-password"]'))`)
  );
  assert.equal(
    await page(`Boolean(document.querySelector('input[autocomplete="one-time-code"]'))`),
    false
  );
  process.stdout.write(
    "Recovery remains usable after resizing and returns to sign-in by keyboard.\n"
  );
}

async function verify({ page, send }) {
  const waiting = {
    server: origin,
    email: "recovery@example.test",
    expiresAt: Date.now() + 60_000,
  };
  await send("Page.navigate", { url: `${origin}/fixture` });
  await check("the fixture origin", () =>
    page(`location.href === ${JSON.stringify(`${origin}/fixture`)}`)
  );
  await page(
    `localStorage.setItem("taskies.password-recovery", ${JSON.stringify(JSON.stringify(waiting))})`
  );
  await send("Page.navigate", { url: link(origin) });
  const form = passwordForm;
  await check("the recovery form", () => page(`Boolean(${form})`));
  assert.equal(await page("location.href"), `${origin}/auth/recover`);
  assert.equal(requests.length, 0, "Opening the link must not request a password reset");
  // The fragment is cleared and both password fields are empty at this point.
  await saveScreen(send, "choose-new-password");
  await page(`document.addEventListener('submit', () => performance.mark('recovery-submit'), {
    capture: true, once: true
  })`);

  for (const index of [0, 1]) {
    const field = `(${form}).querySelectorAll('input[type=password]')[${index}]`;
    assert(await page(`${field}.focus(); document.activeElement === ${field}`));
    await send("Input.insertText", { text: password });
  }
  assert.equal(requests.length, 0, "Entering the password must not request a reset");
  await page(`(${form}).querySelector('button[type=submit]').click()`);
  await check("a password reset request after submitting", () => requests.length > 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { token });
  const timing = `performance.getEntriesByName(${JSON.stringify(origin + reset)}, 'resource')`;
  await check("the completed reset request", () => page(`${timing}.length === 1`));
  assert(
    await page(
      `${timing}[0].startTime >= performance.getEntriesByName('recovery-submit')[0].startTime`
    ),
    "The browser must start the reset request after the submit event"
  );
  process.stdout.write(
    "Recovery link fragment cleared and reset requested only after submission.\n"
  );
}
