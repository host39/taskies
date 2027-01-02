// What the service worker may touch. Run with `pnpm --filter <web package> test`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const build = {
  version: "1",
  entries: ["/static/js/index.1.js"],
  files: ["/static/js/index.1.js"],
  publicFiles: ["/theme.js"],
  serverPaths: ["/api", "/health"],
};

const app = "https://app.example.com";

function worker(clients) {
  const listeners = {};
  const source = readFileSync(path.join(import.meta.dirname, "../../pwa/worker.js"), "utf8");
  vm.runInNewContext(source.replace('"__BUILD__"', JSON.stringify(build)), {
    URL,
    setTimeout: () => 0,
    fetch: async () => new Response(""),
    caches: { match: async () => new Response("") },
    self: {
      location: { origin: app },
      clients,
      addEventListener: (name, listener) => {
        listeners[name] = listener;
      },
    },
  });
  return listeners;
}

/** Whether the worker answers a request, or leaves it to the browser. */
function answers(url, { method = "GET", destination = "", headers = {} } = {}) {
  const listeners = worker();
  let answered = false;
  listeners.fetch({
    request: { url, method, destination, headers: new Headers(headers) },
    respondWith: () => {
      answered = true;
    },
  });
  return answered;
}

test("answers pages and the files of the build", () => {
  assert.equal(answers(`${app}/lists/1`, { destination: "document" }), true);
  assert.equal(answers(`${app}/static/js/index.1.js`), true);
  assert.equal(answers(`${app}/theme.js`), true);
});

test("never touches the server's own paths, so no private answer is saved", () => {
  assert.equal(answers(`${app}/api/lists`), false);
  assert.equal(answers(`${app}/api/files/1`, { destination: "document" }), false);
  assert.equal(answers(`${app}/health`), false);
});

test("leaves writes, other servers, partial requests and unknown files to the browser", () => {
  assert.equal(answers(`${app}/static/js/index.1.js`, { method: "POST" }), false);
  assert.equal(answers("https://other.example.com/static/a.js"), false);
  assert.equal(answers(`${app}/static/a.mp3`, { headers: { Range: "bytes=0-1" } }), false);
  assert.equal(answers(`${app}/photo.jpg`), false);
  assert.equal(answers(`${app}/editor.html`, { destination: "iframe" }), false);
});

async function click(data, clients) {
  const opened = [];
  let closed = false;
  let handled;
  worker({
    matchAll: async () => clients,
    openWindow: async (target) => opened.push(target),
  }).notificationclick({
    notification: { data, close: () => (closed = true) },
    waitUntil: (work) => (handled = work),
  });
  await handled;
  assert.equal(closed, true);
  return opened;
}

test("a reminder focuses Taskies and sends the task link without navigating the existing window", async () => {
  let focused = 0;
  const messages = [];
  const taskies = {
    url: `${app}/inbox`,
    async focus() {
      focused += 1;
      return this;
    },
    postMessage: (message) => messages.push(JSON.parse(JSON.stringify(message))),
  };
  const other = { url: "https://other.example.com/inbox" };
  const api = { url: `${app}/api/` };
  const nested = { url: `${app}/inbox`, frameType: "nested" };
  const opened = await click({ kind: "taskies-reminder", taskId: "task_1" }, [
    other,
    api,
    nested,
    taskies,
  ]);
  assert.deepEqual(opened, []);
  assert.equal(focused, 1);
  assert.deepEqual(messages, [{ type: "reminder-click", search: "?task=task_1" }]);
});

test("a notification opens only a validated Taskies task or the Taskies home page", async () => {
  const clients = [{ url: "https://other.example.com" }];
  assert.deepEqual(await click({ kind: "taskies-reminder", taskId: "task-1" }, clients), [
    `${app}/?task=task-1`,
  ]);
  assert.deepEqual(await click({ kind: "taskies-summary" }, clients), [`${app}/`]);
  assert.deepEqual(
    await click({ kind: "taskies-reminder", taskId: "//other.example.com/inbox" }, clients),
    []
  );
});
