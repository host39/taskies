import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect as connectMcp } from "../support/mcp-client.mjs";

const forward = process.env.AUTHELIA_TEST_MODE === "forward";
const multi = process.env.AUTHELIA_TEST_MODE === "multi";
const web = forward ? "https://127.0.0.1:5488" : "http://127.0.0.1:5487";
const [directory, fingerprint, hosted] = process.argv.slice(2);
const primary = {
  api: forward ? web : "http://127.0.0.1:5486",
  provider: "https://127.0.0.1:5485",
  button: forward ? "Sign in with Single Sign-On" : "Sign in with Authelia",
  workspace: "Authelia Workspace",
  identity: "OIDC Smoke User",
  username: "smoke",
  setup: process.env.OIDC_SETUP,
  password: process.env.OIDC_PASSWORD,
};
const second = {
  api: "http://127.0.0.1:5489",
  provider: "https://127.0.0.3:5490",
  button: "Sign in with Second Authelia",
  workspace: "Second Authelia Workspace",
  identity: "OIDC Second User",
  username: "other-smoke",
  setup: process.env.OIDC_SECOND_SETUP,
  password: process.env.OIDC_SECOND_PASSWORD,
};
for (const key of ["OIDC_SETUP", "OIDC_PASSWORD", "OIDC_SECOND_SETUP", "OIDC_SECOND_PASSWORD"]) {
  delete process.env[key];
}
const accounts = multi ? [primary, second] : [primary];
assert(directory && fingerprint && accounts.every(({ setup, password }) => setup && password));
const apis = new Set(accounts.map((account) => account.api));
const providers = new Set(accounts.map((account) => account.provider));

const browser = spawn(
  process.env.CHROME_BIN || "chromium",
  [
    "--headless",
    "--no-first-run",
    "--disable-background-networking",
    "--no-proxy-server",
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
    if (!apis.has(endpoint.origin) && !providers.has(endpoint.origin)) return;
    if (!endpoint.pathname.startsWith("/api/")) return;
    responses.set(endpoint.origin + endpoint.pathname, status);
    if (apis.has(endpoint.origin) && status >= 200 && status < 300) {
      const key = endpoint.origin + endpoint.pathname;
      successes.set(key, (successes.get(key) ?? 0) + 1);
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

// Reuse the portal session from the web sign-in. The OAuth client only talks to hosted MCP.
async function verifyHosted(send, page) {
  const callback = createServer((_request, response) => response.end("Connected")).unref();
  try {
    const tool = await connectMcp(hosted, callback, async (url) => {
      await send("Page.navigate", { url });
      await page("Allow read-only access through Authelia", hosted, () => {
        const form = document.querySelector('form[action="/authorize"]');
        const provider = form?.querySelector('button[value="provider"]');
        if (!provider || !form.elements.read_only) return false;
        form.elements.read_only.checked = true;
        provider.click();
        return true;
      });
    });
    const result = await tool(1, "list_projects", {});
    assert(Array.isArray(result.projects));
    await writeFile(join(directory, "mcp-connected"), "");
    process.stdout.write("Hosted MCP signed in with Authelia and listed projects.\n");
  } finally {
    callback.close();
    callback.closeAllConnections();
  }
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

  const portalLogin = (account, finished = () => false) =>
    check(`Authelia sign-in for ${account.workspace}`, async () => {
      if (finished()) return true;
      const expression = inPage(
        account.provider,
        (credentials) => {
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
          if (username.value !== credentials.username || password.value !== credentials.password) {
            set(username, credentials.username);
            set(password, credentials.password);
            return false;
          }
          button.click();
          return true;
        },
        { username: account.username, password: account.password }
      );
      const { result } = await send("Runtime.evaluate", { expression });
      return result.value === true;
    });

  const count = (account, path) => successes.get(account.api + path) ?? 0;
  const accountsPage = () => send("Page.navigate", { url: `${web}/settings/accounts` });
  const providerButton = async (account) => {
    if (!forward) {
      await page(
        "Provider address before sign-in",
        web,
        ({ label, host }, { exact }) =>
          exact("main button", label)?.parentElement?.textContent.includes(host) === true,
        { label: account.button, host: new URL(account.provider).host }
      );
    }
    await page("Taskies provider sign-in", web, click, account.button);
  };
  const open = (account) =>
    page(
      "Open account details",
      web,
      (name, { exact }) => {
        const button = exact("main button .pref-label", name)?.closest("button");
        if (!button) return false;
        button.click();
        return true;
      },
      account.workspace
    );
  const accountDetails = async (account) => {
    await page("Administrator account in Settings", web, (_input, { exact }) =>
      Boolean(exact("main a", "Manage Server Accounts"))
    );
    if (multi || forward) {
      await page(
        "Selected identity and server",
        web,
        ({ api, identity }) => {
          const main = document.querySelector("main")?.textContent;
          return main?.includes(api) === true && main.includes(identity);
        },
        { api: account.api, identity: account.identity }
      );
    }
  };
  const syncNow = async (account) => {
    const previous = count(account, "/api/v1/sync");
    await page("Sync Now", web, click, "Sync Now");
    await check(
      `Authenticated sync for ${account.workspace}`,
      () => count(account, "/api/v1/sync") > previous
    );
  };
  const connect = async (account) => {
    await accountsPage();
    if (forward) await portalLogin(account);
    await page("Taskies account type", web, (_input, { exact }) => {
      const button = exact("main button .pref-label", "Taskies Server")?.closest("button");
      if (button) {
        button.click();
        return true;
      }
      exact("main button", "Add Account")?.click();
      return false;
    });
    await enter("Taskies server address", web, focus, 'main input[type="url"]', account.api);
    await enter("Taskies sidebar name", web, focusLabel, "Name in the Sidebar", account.workspace);
    await page("Taskies server form", web, click, "Next");
    await enter("Taskies setup token", web, focusLabel, "Setup Token", account.setup);
    await providerButton(account);
    if (!forward) await portalLogin(account);
    await open(account);
    await accountDetails(account);
    const paths = forward
      ? ["/api/auth/forward/setup"]
      : ["/api/auth/oidc/session", "/api/auth/oidc/setup"];
    for (const path of paths) assert(count(account, path), `Expected ${path} at ${account.api}`);
    await syncNow(account);
  };
  const signInAgain = async (account) => {
    const path = forward ? "/api/auth/forward/session" : "/api/auth/oidc/session";
    const previous = count(account, path);
    const finished = () => count(account, path) > previous;
    await page("Taskies sign-out", web, click, "Sign Out");
    await page("Taskies re-sign-in", web, click, "Sign In");
    await providerButton(account);
    if (!forward) await portalLogin(account, finished);
    await check("Taskies reconnected to the selected server", finished);
    // The OIDC callback returns to Accounts. Forward auth stays on the selected account.
    if (!forward) await open(account);
    await accountDetails(account);
    await syncNow(account);
  };

  await send("Page.bringToFront");
  await send("Network.enable");
  for (const account of accounts) await connect(account);
  if (multi) {
    await accountsPage();
    await open(primary);
    await accountDetails(primary);
    await signInAgain(primary);
    await accountsPage();
    await open(second);
    await accountDetails(second);
    await syncNow(second);
    process.stdout.write(
      "Two real Authelia providers stayed bound to their selected Taskies accounts.\n"
    );
    return;
  }
  if (hosted) await verifyHosted(send, page);
  if (forward) await signInAgain(primary);
  process.stdout.write(
    forward
      ? "Real Authelia forward auth created the administrator, re-signed in and synced.\n"
      : "Real Authelia sign-in created the first Taskies administrator and synced successfully.\n"
  );
}

const closed = once(browser, "close");
const timeout = AbortSignal.timeout(multi ? 220000 : 110000);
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
