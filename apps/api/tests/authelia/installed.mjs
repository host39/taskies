// Drive only the two disposable Authelia login pages. Chrome follows the redirects itself.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { login } from "#api-test/authelia/portal";

const [work, portFile] = process.argv.slice(2);
const accounts = new Map([
  ["https://127.0.0.1:16581", "one"],
  ["https://127.0.0.1:16583", "two"],
]);

async function submit(port, page) {
  if (!URL.canParse(page.url)) return false;
  const origin = new URL(page.url).origin;
  const username = accounts.get(origin);
  if (!username || page.type !== "page" || !/^[a-zA-Z0-9_-]+$/.test(page.id)) return false;
  const password = (await readFile(join(work, username, "password"), "utf8")).trim();
  const expression = `location.origin === ${JSON.stringify(origin)} &&
    (${login})(${JSON.stringify({ username, password })})`;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${page.id}`);
  try {
    return await new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(false), 2000);
      socket.onopen = () => {
        socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression } }));
      };
      socket.onmessage = ({ data }) => {
        const response = JSON.parse(data);
        if (response.id === 1) {
          clearTimeout(timeout);
          resolve(response.result?.result?.value === true);
        }
      };
      socket.onerror = socket.onclose = () => resolve(false);
    });
  } finally {
    socket.close();
  }
}

// Android opens a tab for each account and can reuse the first portal session.
const deadline = Date.now() + 360000;
while (Date.now() < deadline) {
  await delay(250);
  const port = Number((await readFile(portFile, "utf8").catch(() => "")).split("\n")[0]);
  if (!port) continue;
  const pages = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2000),
    redirect: "error",
  })
    .then((response) => response.json())
    .catch(() => []);
  for (const page of pages) {
    if (await submit(port, page)) {
      process.stdout.write("Submitted the disposable Authelia sign-in form.\n");
      if (process.env.ANDROID_SERIAL === undefined) process.exit(0);
      await delay(1000);
    }
  }
}
process.exitCode = 1;
