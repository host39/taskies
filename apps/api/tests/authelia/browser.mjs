import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const forward = process.env.AUTHELIA_TEST_MODE === "forward";
const web = forward ? "https://127.0.0.1:5488" : "http://127.0.0.1:5487";
const api = forward ? web : "http://127.0.0.1:5486";
const provider = "https://127.0.0.1:5485";
const [directory, fingerprint] = process.argv.slice(2);
const { OIDC_SETUP: setup, OIDC_PASSWORD: password } = process.env;
delete process.env.OIDC_SETUP;
delete process.env.OIDC_PASSWORD;
assert(directory && fingerprint && setup && password);

const browser = spawn(
  process.env.CHROME_BIN || "chromium",
  [
    "--headless",
    "--no-first-run",
    "--disable-background-networking",
    "--remote-debugging-pipe",
    `--user-data-dir=${join(directory, "chromium")}`,
    `--ignore-certificate-errors-spki-list=${fingerprint}`,
    ...(process.env.CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
);

function channel() {
  let sequence = 0;
  let buffer = "";
  const pending = new Map();
  const successes = new Map();
  const responses = new Map();
  const record = ({ url, status }) => {
    const endpoint = new URL(url);
    if (endpoint.origin !== api && endpoint.origin !== provider) return;
    if (!endpoint.pathname.startsWith("/api/")) return;
    responses.set(endpoint.origin + endpoint.pathname, status);
    if (endpoint.origin === api && status >= 200 && status < 300) {
      successes.set(endpoint.pathname, (successes.get(endpoint.pathname) ?? 0) + 1);
    }
  };
  browser.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    const packets = (buffer + chunk).split("\0");
    buffer = packets.pop();
    for (const packet of packets) {
      const message = JSON.parse(packet);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      if (message.method === "Network.responseReceived") record(message.params.response);
    }
  });
  const call = async (method, params = {}, sessionId) => {
    const id = ++sequence;
    const answer = new Promise((resolve) => pending.set(id, resolve));
    browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    const reply = await answer;
    assert(!reply.error, `Chromium failed to run ${method}`);
    return reply.result;
  };
  return { call, successes, responses };
}

// Expressions check the exact loopback origin before filling controls. No cookies, credentials,
// OAuth response parameters, or request headers are read from Chromium.
function inPage(origin, operation, input) {
  return `(() => {
    if (location.origin !== ${JSON.stringify(origin)} || document.readyState === "loading") return false;
    const exact = (selector, title) =>
      Array.from(document.querySelectorAll(selector)).find(e => e.textContent.trim() === title);
    return (${operation})(${JSON.stringify(input)}, { exact });
  })()`;
}

async function verify() {
  const { call, successes, responses } = channel();
  const { targetId } = await call("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => call(method, params, sessionId);
  const check = async (step, condition) => {
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      if (await condition()) return;
      await delay(100);
    }
    const { result } = await send("Runtime.evaluate", {
      expression: "location.origin + location.pathname",
    });
    throw new Error(
      `Timed out at ${step} (${result.value}). Responses: ${JSON.stringify([...responses])}`
    );
  };
  const page = (step, origin, operation, input = null) =>
    check(step, async () => {
      const { result } = await send("Runtime.evaluate", {
        expression: inPage(origin, operation, input),
      });
      return result.value === true;
    });

  const enter = async (step, origin, control, selector, text) => {
    await page(step, origin, control, selector);
    await send("Input.insertText", { text });
  };
  const focus = (selector) => {
    const field = document.querySelector(selector);
    if (!field) return false;
    field.focus();
    return true;
  };
  const focusLabel = (label, { exact }) => {
    const field = exact("main label", label)?.control;
    if (!field) return false;
    field.focus();
    return true;
  };
  const click = (label, { exact }) => {
    const button = exact("main button", label);
    if (!button || button.disabled) return false;
    button.click();
    return true;
  };

  const portalLogin = () =>
    page(
      "Authelia sign-in",
      provider,
      (secret) => {
        const username = document.querySelector("#username-textfield");
        const password = document.querySelector("#password-textfield");
        const button = document.querySelector("#sign-in-button");
        if (!username || !password || !button || button.disabled) return false;
        const set = (field, value) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
            field,
            value
          );
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        if (username.value !== "smoke" || password.value !== secret) {
          set(username, "smoke");
          set(password, secret);
          return false;
        }
        button.click();
        return true;
      },
      password
    );

  await send("Page.bringToFront");
  await send("Network.enable");
  await send("Page.navigate", { url: `${web}/settings/accounts` });
  if (forward) await portalLogin();
  await page("Taskies account type", web, () => {
    const button = Array.from(document.querySelectorAll("main button")).find((item) =>
      item.textContent.startsWith("Taskies Server")
    );
    if (!button) return false;
    button.click();
    return true;
  });
  await enter("Taskies server address", web, focus, 'main input[type="url"]', api);
  await enter("Taskies sidebar name", web, focusLabel, "Name in the Sidebar", "Authelia Workspace");
  await page("Taskies server form", web, click, "Next");
  await enter("Taskies setup token", web, focusLabel, "Setup Token", setup);
  await page(
    "Taskies first account setup",
    web,
    click,
    forward ? "Sign in with Single Sign-On" : "Sign in with Authelia"
  );
  if (!forward) await portalLogin();

  await page("Taskies account after sign-in", web, () => {
    const account = Array.from(document.querySelectorAll("main button")).find((button) =>
      button.textContent.includes("Authelia Workspace")
    );
    if (!account) return false;
    account.click();
    return true;
  });
  await page("Administrator account in Settings", web, (_input, { exact }) =>
    Boolean(exact("main a", "Manage Server Accounts"))
  );
  if (forward) {
    await page("Forwarded account name", web, () =>
      document.querySelector("main")?.textContent.includes("OIDC Smoke User")
    );
  }
  const paths = forward
    ? ["/api/auth/forward/setup"]
    : ["/api/auth/oidc/session", "/api/auth/oidc/setup"];
  for (const path of paths) {
    assert(successes.get(path), `Expected a successful ${path} request`);
  }
  const syncNow = async () => {
    const previous = successes.get("/api/v1/sync") ?? 0;
    await page("Sync Now", web, click, "Sync Now");
    await check("authenticated sync", () => (successes.get("/api/v1/sync") ?? 0) > previous);
  };
  await syncNow();

  if (forward) {
    await page("Taskies sign-out", web, click, "Sign Out");
    await page("Taskies re-sign-in", web, click, "Sign In");
    await page("Repeat forward-auth sign-in", web, click, "Sign in with Single Sign-On");
    await check("forward-auth session", () => successes.get("/api/auth/forward/session"));
    await syncNow();
  }
  process.stdout.write(
    forward
      ? "Real Authelia forward auth created the administrator, re-signed in and synced.\n"
      : "Real Authelia sign-in created the first Taskies administrator and synced successfully.\n"
  );
}

const closed = once(browser, "close");
const timeout = AbortSignal.timeout(110000);
try {
  await Promise.race([
    verify(),
    closed.then(() => {
      throw new Error("Chromium closed before Taskies sign-in finished");
    }),
    once(timeout, "abort").then(() => {
      throw new Error("Authelia browser smoke test timed out");
    }),
  ]);
} finally {
  browser.kill();
  await closed;
}
