import { expect, test } from "@rstest/core";
import { DavClient } from "@web/sync/dav";
import { accountRequest } from "@web/sync/request";

const address = "https://calendar.example.org/dav/";

test("account requests reject redirects in browsers and native clients", async () => {
  let options: RequestInit | undefined;
  const response = accountRequest(
    async (_, init) => {
      options = init;
      return Response.redirect(address);
    },
    address,
    { method: "POST", redirect: "follow" }
  );
  await expect(response).rejects.toThrow("redirect");
  expect(options).toMatchObject({ redirect: "error", maxRedirections: 0 });
  expect(options?.signal).toBeDefined();
});

test("a request deadline and caller cancellation both reach the transport", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const response = accountRequest(
      async (_, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Missing signal");
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      address,
      { signal: controller.signal },
      cancel ? 30_000 : 10
    );
    if (cancel) controller.abort();
    await expect(response).rejects.toMatchObject({ name: cancel ? "AbortError" : "TimeoutError" });
  }
});

test("DAV accepts a relative resource but rejects a different origin before transport", async () => {
  const requests: string[] = [];
  const client = new DavClient(
    async (url) => {
      requests.push(url);
      return new Response(null, { status: 204 });
    },
    address,
    "fixture",
    { name: "DAV", help: "", join: (base, href) => new URL(href, base).href, parse: (xml) => xml }
  );
  await client.send("GET", "calendar.ics");
  for (const href of [
    "https://other.example.org/",
    "http://calendar.example.org/",
    "https://calendar.example.org:8443/",
  ]) {
    await expect(client.send("GET", href)).rejects.toThrow("configured server");
  }
  expect(requests).toEqual([`${address}calendar.ics`]);
});
