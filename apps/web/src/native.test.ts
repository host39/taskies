import { describe, expect, test } from "@rstest/core";
import { routeFetch } from "@web/native";

describe("routeFetch", () => {
  const calls: string[] = [];
  const own = (async () => {
    calls.push("own");
    return new Response();
  }) as typeof fetch;
  const app = (async () => {
    calls.push("app");
    return new Response();
  }) as typeof fetch;
  const route = routeFetch(own, app, "tauri://localhost");

  test("sends other origins through the app and keeps the app's own files", async () => {
    calls.length = 0;
    await route("https://dav.example.com/calendars/");
    await route(new URL("http://localhost:3000/api/v1/sync"));
    await route(new Request("https://api.example.com/health"));
    await route("tauri://localhost/static/wasm/domain.wasm");
    await route("data:text/plain,hi");
    expect(calls).toEqual(["app", "app", "app", "own", "own"]);
  });
});
