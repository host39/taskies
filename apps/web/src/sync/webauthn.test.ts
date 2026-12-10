import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { keySupport, knownSupport, rpId } from "@web/sync/webauthn";
import { type FakeBrowser, FakeKey, fakeBrowser } from "@web/testing/authenticator";
import { loadTestCrypto } from "@web/testing/domain";

beforeAll(async () => {
  await loadTestCrypto();
});

let browser: FakeBrowser | undefined;
afterEach(() => {
  browser?.restore();
  delete (globalThis as { isTauri?: boolean }).isTauri;
});

describe("security key support", () => {
  test("a browser with WebAuthn on a domain can use keys", async () => {
    browser = fakeBrowser(new FakeKey("blue"));
    expect(rpId()).toBe("tasks.example.com");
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

  test("the Tauri apps hide keys: their web views lack WebAuthn", async () => {
    browser = fakeBrowser(new FakeKey("blue"));
    (globalThis as { isTauri?: boolean }).isTauri = true;
    expect(await keySupport()).toBe(false);
  });

  test("no WebAuthn, or a page on an IP address, cannot use keys", async () => {
    expect(await keySupport()).toBe(false);
    browser = fakeBrowser(new FakeKey("blue"), { hostname: "192.168.1.20" });
    expect(await keySupport()).toBe(false);
  });
});
