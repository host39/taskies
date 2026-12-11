import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { type CreationOptionsJson, evaluationOptions } from "@taskies/wasm/crypto";
import { createKey, getKey, keyPath, keySupport, knownSupport, rpId } from "@web/sync/webauthn";
import {
  type FakeApp,
  type FakeBrowser,
  FakeKey,
  fakeApp,
  fakeBrowser,
} from "@web/testing/authenticator";
import { loadTestCrypto } from "@web/testing/domain";

beforeAll(async () => {
  await loadTestCrypto();
});

let browser: FakeBrowser | undefined;
let app: FakeApp | undefined;
afterEach(() => {
  app?.restore();
  app = undefined;
  browser?.restore();
  browser = undefined;
  delete (globalThis as { isTauri?: boolean }).isTauri;
});

const SERVER = "https://sync.example.org/api";
/** A 16-byte PRF salt, base64url. */
const SALT = "c2FsdC1zYWx0LXNhbHQtMQ";

describe("security key support", () => {
  test("a browser with WebAuthn on a domain can use keys", async () => {
    browser = fakeBrowser(new FakeKey("blue"));
    expect(keyPath()).toBe("browser");
    // The page's hostname, whatever server the account is on: a browser allows no other.
    expect(rpId(SERVER)).toBe("tasks.example.com");
    expect(await keySupport()).toBe(true);
    expect(knownSupport()).toBe(true);
  });

  test("a browser that reports PRF support can, one that reports none cannot", async () => {
    browser = fakeBrowser(new FakeKey("blue"), { capabilities: { "extension:prf": true } });
    expect(await keySupport()).toBe(true);
    browser.restore();
    browser = fakeBrowser(new FakeKey("blue"), { capabilities: { "extension:prf": false } });
    expect(await keySupport()).toBe(false);
    expect(knownSupport()).toBe(false);
  });

  test("the Linux, macOS, and iOS apps have no way to keys, even where the web view has WebAuthn", async () => {
    browser = fakeBrowser(new FakeKey("blue"));
    for (const platform of ["linux", "macos", "ios"] as const) {
      app = fakeApp(platform);
      expect(keyPath()).toBe("none");
      expect(await keySupport()).toBe(false);
      expect(app.calls).toEqual([]);
      app.restore();
    }
  });

  test("the Windows app uses WebView2's WebAuthn on the app's own hostname", async () => {
    browser = fakeBrowser(new FakeKey("blue"), { hostname: "tauri.localhost" });
    app = fakeApp("windows");
    expect(keyPath()).toBe("browser");
    expect(rpId(SERVER)).toBe("tauri.localhost");
    expect(await keySupport()).toBe(true);
    const asserted = await getKey(evaluationOptions("tauri.localhost", browser.key.id, SALT));
    expect(asserted.clientExtensionResults?.prf?.results?.first).toBe(browser.key.output(SALT));
    expect(browser.calls.map((call) => call.kind)).toEqual(["get"]);
    expect(app.calls).toEqual([]);
  });

  test("the Android app asks Credential Manager for the server's relying party", async () => {
    browser = fakeBrowser(new FakeKey("browser"));
    app = fakeApp("android");
    expect(keyPath()).toBe("android");
    expect(rpId(SERVER)).toBe("sync.example.org");
    expect(rpId("not a url")).toBe("");
    expect(await keySupport()).toBe(true);

    const creation: CreationOptionsJson = {
      rp: { id: "sync.example.org", name: "Taskies" },
      user: { id: "dXNlcg", name: "Work", displayName: "Work encryption" },
      challenge: "Y2hhbGxlbmdl",
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      timeout: 60_000,
      excludeCredentials: [],
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      attestation: "none",
      extensions: { credProps: true, prf: { eval: { first: SALT } } },
    };
    const created = await createKey(creation);
    expect(created.id).toBe(app.key.id);
    expect(created.clientExtensionResults?.prf).toEqual({
      enabled: true,
      results: { first: app.key.output(SALT) },
    });
    const asserted = await getKey(evaluationOptions("sync.example.org", app.key.id, SALT));
    expect(asserted.clientExtensionResults?.prf?.results?.first).toBe(app.key.output(SALT));

    // The options cross as WebAuthn JSON; the page's own WebAuthn is never asked.
    expect(app.calls.map((call) => call.command)).toEqual([
      "plugin:credentials|support",
      "plugin:credentials|create",
      "plugin:credentials|get",
    ]);
    expect(JSON.parse(String(app.calls[2]?.args.options)).rpId).toBe("sync.example.org");
    expect(browser.calls).toEqual([]);
  });

  test("a closed Credential Manager sheet is a cancel, other failures a plain message", async () => {
    app = fakeApp("android");
    const options = evaluationOptions("sync.example.org", app.key.id, SALT);
    app.fail = "Cancelled";
    await expect(getKey(options)).rejects.toMatchObject({ name: "Cancelled" });
    app.fail = "InvalidState";
    await expect(getKey(options)).rejects.toThrow("already set up");
    app.fail = "Failed";
    await expect(getKey(options)).rejects.toThrow("The key could not be used.");
  });

  test("no WebAuthn, or a page on an IP address, cannot use keys", async () => {
    expect(await keySupport()).toBe(false);
    browser = fakeBrowser(new FakeKey("blue"), { hostname: "192.168.1.20" });
    expect(await keySupport()).toBe(false);
  });
});
