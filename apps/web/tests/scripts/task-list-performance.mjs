import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRsbuild } from "@rsbuild/core";
import { check, withPage } from "#web-test/support/browser";

const [url, size, only, mode] = process.argv.slice(2);
const count = Number(size ?? (url ? 1000 : 320));
assert(Number.isSafeInteger(count) && count >= 20);
assert(only === undefined || only === "List" || only === "Board");
const verifyDrag = !url || mode === "drag";

async function previewBuild() {
  const preview = await createRsbuild({
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    rsbuildConfig: { server: { host: "127.0.0.1", port: 0, printUrls: false } },
  });
  return preview.preview();
}

async function evaluate(send, expression) {
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  assert(!exceptionDetails, result.description ?? "Browser evaluation failed");
  return result.value;
}

function seed(count) {
  const request = indexedDB.open("taskies");
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction(["projects", "tasks"], "readwrite");
      const projects = transaction.objectStore("projects").getAll();
      projects.onsuccess = () => {
        const inbox = projects.result.find((project) => project.inbox);
        if (!inbox) {
          transaction.abort();
          return;
        }
        const tasks = transaction.objectStore("tasks");
        tasks.clear();
        for (let order = 0; order < count; order++) {
          tasks.put({
            id: `row-${order}`,
            projectId: inbox.id,
            sectionId: null,
            parentId: null,
            title: `Fixture Task ${order}`,
            notes: "",
            due: null,
            completedAt: null,
            labels: [],
            priority: 4,
            order,
            createdAt: 1,
            updatedAt: 1,
          });
        }
      };
      transaction.oncomplete = () => {
        database.close();
        resolve(true);
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error ?? new Error("Inbox is missing"));
      };
    };
  });
}

function tick(selector) {
  const checkbox = document.querySelector(selector);
  if (!checkbox) throw new Error(`Missing ${selector}`);
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Task stayed open"));
    }, 15_000);
    const observer = new MutationObserver(() => {
      if (checkbox.isConnected) return;
      observer.disconnect();
      clearTimeout(deadline);
      document.querySelector("main input[type=checkbox]")?.getBoundingClientRect();
      resolve(performance.now() - started);
    });
    observer.observe(document.querySelector("main"), { childList: true, subtree: true });
    checkbox.click();
  });
}

async function metrics(send) {
  const result = await send("Performance.getMetrics");
  return Object.fromEntries(result.metrics.map(({ name, value }) => [name, value]));
}

function movedOnDisk(first, second) {
  const request = indexedDB.open("taskies");
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction("tasks");
      const tasks = transaction.objectStore("tasks");
      const earlier = tasks.get(`row-${first}`);
      const later = tasks.get(`row-${second}`);
      transaction.oncomplete = () => {
        database.close();
        resolve(earlier.result?.order > later.result?.order);
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    };
  });
}

async function verifyMoves(page, send, row, count) {
  const grip = (index) => `button[aria-label="Move Fixture Task ${index}"]`;
  const open = (index) => `${row} input[aria-label="Complete Fixture Task ${index}"]`;
  const query = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const center = (selector) =>
    page(`(() => {
      const rect = ${query(selector)}.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
  const movedAfter = (index) =>
    page(`!!(${query(open(index + 1))}.compareDocumentPosition(${query(open(index))}) & 4)`);
  const over = (index) =>
    page(`Array.from(document.querySelectorAll('[aria-live="assertive"]')).some(
      (element) => element.textContent.includes("is over Fixture Task ${index}.")
    )`);
  const keyboard = async (key, code, windowsVirtualKeyCode) => {
    for (const type of ["keyDown", "keyUp"]) {
      await send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode });
    }
  };

  const first = count - 12;
  if (count > 200) {
    assert.equal(await page(`${query(grip(first))}.hasAttribute("aria-describedby")`), false);
  }
  await page(`${query(grip(first))}.focus()`);
  await check("the focused keyboard handle and its neighbor register", () =>
    page(
      `${query(grip(first))}.hasAttribute("aria-describedby") && ${query(grip(first + 1))}.hasAttribute("aria-describedby")`
    )
  );
  const { result } = await send("Runtime.evaluate", { expression: "document" });
  try {
    const keydownListeners = async () => {
      const { listeners } = await send("DOMDebugger.getEventListeners", {
        objectId: result.objectId,
      });
      return listeners.filter(({ type }) => type === "keydown").length;
    };
    const initialListeners = await keydownListeners();
    await keyboard(" ", "Space", 32);
    await check("the keyboard picks up a task", () =>
      page('!!document.querySelector(".drag-ghost")')
    );
    // dnd-kit attaches its document key listener on a timer after showing the overlay.
    await check(
      "the keyboard sensor is listening for movement",
      async () => (await keydownListeners()) > initialListeners
    );
  } finally {
    await send("Runtime.releaseObject", { objectId: result.objectId });
  }
  await keyboard("ArrowDown", "ArrowDown", 40);
  await check("the keyboard reaches the neighboring task", () => over(first + 1));
  await keyboard(" ", "Space", 32);
  await check("a keyboard move persists in the visible order", () => movedAfter(first));
  await check("the keyboard drag ends", () => page('!document.querySelector(".drag-ghost")'));

  const second = count - 8;
  await page(`${query(grip(second))}.scrollIntoView({ block: "center", behavior: "instant" })`);
  await check("the pointer handle and its neighbor register", () =>
    page(
      `${query(grip(second))}.hasAttribute("aria-describedby") && ${query(grip(second + 1))}.hasAttribute("aria-describedby")`
    )
  );
  let start;
  await check("the pointer can hit the drag handle", async () => {
    start = await center(grip(second));
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start, buttons: 0 });
    return page(
      `${query(grip(second))}.contains(document.elementFromPoint(${start.x}, ${start.y}))`
    );
  });
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...start,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: start.x + 9,
    y: start.y,
    buttons: 1,
  });
  await check("the pointer picks up a task", () => page('!!document.querySelector(".drag-ghost")'));
  const target = await center(open(second + 1));
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...target, buttons: 1 });
  await check("the pointer reaches the neighboring task", () => over(second + 1));
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    ...target,
    button: "left",
    clickCount: 1,
  });
  await check("a pointer move persists in the visible order", () => movedAfter(second));

  await check(
    "both moves commit to the browser store",
    async () =>
      (await evaluate(send, `(${movedOnDisk})(${first}, ${first + 1})`)) &&
      (await evaluate(send, `(${movedOnDisk})(${second}, ${second + 1})`))
  );
  const previousDocument = await page("performance.timeOrigin");
  await send("Page.reload");
  await check("reordered tasks return from storage", () =>
    page(`performance.timeOrigin !== ${previousDocument} && !!${query(open(first))}`)
  );
  assert(await movedAfter(first));
  assert(await movedAfter(second));
}

const preview = url ? undefined : await previewBuild();
try {
  const origin = new URL(url ?? `http://127.0.0.1:${preview.port}/`);
  assert.equal(origin.hostname, "127.0.0.1");

  await withPage(
    async ({ page, send }) => {
      await send("Emulation.setDeviceMetricsOverride", {
        width: 1400,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      await send("Performance.enable", { timeDomain: "threadTicks" });
      const inbox = new URL("/inbox", origin);
      const navigate = () => send("Page.navigate", { url: inbox.href });
      await navigate();
      await check("the Inbox controls", () =>
        page('!!document.querySelector("main button.segment")')
      );
      for (const [view, selector] of [
        ["List", ".task-row"],
        ["Board", ".board-card"],
      ]) {
        if (only && view !== only) continue;
        assert(await evaluate(send, `(${seed})(${count})`));
        const previousDocument = await page("performance.timeOrigin");
        await send("Page.reload");
        const button = `button[aria-label="${view}"]`;
        await check(`${view} switch`, () =>
          page(
            `performance.timeOrigin !== ${previousDocument} && !!document.querySelector(${JSON.stringify(button)})`
          )
        );
        await page(`document.querySelector(${JSON.stringify(button)}).click()`);
        await check(`${count} ${view.toLowerCase()} tasks`, () =>
          page(`document.querySelectorAll(${JSON.stringify(selector)}).length === ${count}`)
        );
        if (url) {
          const samples = [];
          for (let sample = 0; sample < 8; sample++) {
            await delay(50);
            const before = await metrics(send);
            const checkbox = `${selector} input[aria-label="Complete Fixture Task ${sample}"]`;
            const duration = await evaluate(send, `(${tick})(${JSON.stringify(checkbox)})`);
            const after = await metrics(send);
            samples.push({
              elapsedMs: +duration.toFixed(1),
              mainThreadMs: +((after.TaskDuration - before.TaskDuration) * 1000).toFixed(1),
            });
          }
          process.stdout.write(`${JSON.stringify({ view, rows: count, samples })}\n`);
        }
        if (verifyDrag) {
          await verifyMoves(page, send, selector, count);
          process.stdout.write(`${view} keyboard and pointer moves survived reload.\n`);
        }
      }
    },
    180_000,
    [
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ]
  );
} finally {
  await preview?.server.close();
}
