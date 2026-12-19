// The sign-in answers the Tauri apps take back from the system browser.

import { describe, expect, test } from "@rstest/core";
import { appRedirect, callbackRoute } from "@web/sync/return";

describe("callbackRoute", () => {
  test("takes the phone apps' link and the desktop loopback request", () => {
    expect(callbackRoute("app.taskies:/oidc?code=abc&state=xyz")).toBe(
      "/auth/callback?code=abc&state=xyz"
    );
    expect(callbackRoute("app.taskies://oidc?error=access_denied&state=s")).toBe(
      "/auth/callback?error=access_denied&state=s"
    );
    expect(callbackRoute("http://127.0.0.1:49152/callback?code=abc&state=xyz")).toBe(
      "/auth/callback?code=abc&state=xyz"
    );
  });

  test("ignores every other link", () => {
    expect(callbackRoute("app.taskies:/tasks/1")).toBeNull();
    expect(callbackRoute("https://127.0.0.1:49152/callback?code=abc")).toBeNull();
    expect(callbackRoute("http://evil.example.com/callback?code=abc")).toBeNull();
    expect(callbackRoute("http://127.0.0.1:49152/other?code=abc")).toBeNull();
    expect(callbackRoute("other.app:/oidc?code=abc")).toBeNull();
    expect(callbackRoute("not a url")).toBeNull();
  });
});

describe("appRedirect", () => {
  test("sends phones to the server's return page", async () => {
    expect(await appRedirect("https://tasks.example.com/", true)).toBe(
      "https://tasks.example.com/api/oidc/app"
    );
  });
});
