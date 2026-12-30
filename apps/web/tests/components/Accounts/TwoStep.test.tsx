// Two-step sign-in in Settings, Accounts: the rows for each state, and the dialogs.

import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Account } from "@taskies/wasm";
import { qrCode } from "@taskies/wasm/crypto";
import { FakeKey, fakeBrowser } from "@test/authenticator";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { FactorTokens } from "@web/components/Accounts/FactorTokens";
import {
  AppDialog,
  CodesDialog,
  KeyDialog,
  type Loaded,
  ProofDialog,
  TwoStep,
} from "@web/components/Accounts/TwoStep";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { SyncError } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";

let sync: Sync;
let account: Account;

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const offline = {
    run: async () => {
      throw new SyncError("The server cannot be reached.", "offline");
    },
  };
  sync = await Sync.open(workspace, store, { taskies: offline, caldav: offline });
  account = await sync.addAccount(
    { kind: "taskies", name: "Work server", url: "https://tasks.example.com", order: 0 },
    "token"
  );
});

function render(initial: Loaded, keys = true): string {
  const browser = fakeBrowser(new FakeKey("taskies"));
  try {
    return renderToString(
      <SyncContext.Provider value={sync}>
        <TwoStep account={account} initial={initial} keys={keys} />
      </SyncContext.Provider>
    );
  } finally {
    browser.restore();
  }
}

const KEY = { id: "k1", label: "Blue key", createdAt: "2026-12-01T00:00:00Z" };

describe("two-step sign-in", () => {
  test("off: a switch to turn it on and a key to add where the server offers keys", () => {
    const html = render({
      status: { factors: [], recoveryCodes: 0, required: false },
      keys: [],
    });
    expect(html).toContain("Two-Step Sign-In");
    expect(html).toContain('role="switch"');
    expect(html).not.toMatch(/role="switch"[^>]*checked=""/);
    expect(html).toContain("Off. Add an app or a key to protect sign-in.");
    expect(html).toContain(">Add Security Key<");
    expect(html).not.toContain("New recovery codes");
  });

  test("on: the app, each key, and the recovery codes left", () => {
    const html = render({
      status: { factors: ["totp", "webauthn", "recovery_code"], recoveryCodes: 8, required: false },
      keys: [KEY],
    });
    expect(html).toMatch(/role="switch"[^>]*checked=""/);
    expect(html).toContain("Authenticator App");
    expect(html).toContain('aria-label="Remove Authenticator App"');
    expect(html).toContain("Blue key");
    expect(html).toContain('aria-label="Remove Blue key"');
    expect(html).toContain("Never used");
    expect(html).toContain("8 left");
  });

  test("a key that signs in on its own is marked as such", () => {
    const html = render({
      status: { factors: ["webauthn", "recovery_code"], recoveryCodes: 8, required: false },
      keys: [KEY, { ...KEY, id: "k2", label: "Laptop passkey", signIn: true }],
      passkeys: true,
    });
    expect(html).toContain("Laptop passkey");
    expect(html.match(/Signs in on its own/g)).toHaveLength(1);
  });

  test("adding a key offers sign-in only where the server has passkey sign-in", () => {
    const dialog = (passkeys: boolean) =>
      renderToString(
        <KeyDialog
          open
          passkeys={passkeys}
          onAdd={async () => undefined}
          onClose={() => undefined}
        />
      );
    expect(dialog(true)).toContain("Use it to sign in (passkey)");
    expect(dialog(false)).not.toContain("Use it to sign in");
  });

  test("a server that lets users choose starts with neither token action selected", () => {
    const html = renderToString(
      <KeyDialog
        open
        passkeys={false}
        confirmDisabled
        tokenPolicy={<FactorTokens asks choice={undefined} onChoice={() => undefined} />}
        onAdd={async () => undefined}
        onClose={() => undefined}
      />
    );
    expect(html).toContain("Revoke Existing Tokens");
    expect(html).toContain("Keep Existing Tokens");
    expect(html).not.toContain('checked=""');
    expect(html).toMatch(/type="submit"[^>]*disabled=""/);
  });

  test("a required account cannot turn it off, and no codes saved is flagged", () => {
    const html = render({
      status: { factors: ["totp"], recoveryCodes: 0, required: true },
      keys: null,
    });
    expect(html).toContain("On. Required for your account.");
    expect(html).toMatch(/role="switch"[^>]*disabled=""/);
    expect(html).toContain("None saved.");
    expect(html).not.toContain(">Add Security Key<");
  });

  test("without WebAuthn here (the Tauri apps) keys cannot be added but are listed", () => {
    const html = render(
      { status: { factors: ["webauthn"], recoveryCodes: 2, required: false }, keys: [KEY] },
      false
    );
    expect(html).not.toContain(">Add Security Key<");
    expect(html).toContain("Blue key");
    expect(html).toContain("Add Authenticator App");
  });

  test("a server with two-step sign-in off shows nothing", () => {
    const html = renderToString(
      <SyncContext.Provider value={sync}>
        <TwoStep account={account} />
      </SyncContext.Provider>
    );
    expect(html).toBe("");
  });

  test("adding an app shows the QR code drawn here and the setup key as text", () => {
    const setup = {
      secret: "JBSWY3DPEHPK3PXP",
      uri: "otpauth://totp/Taskies:jane?secret=JBSWY3DPEHPK3PXP",
    };
    const html = renderToString(
      <AppDialog
        open
        setup={setup}
        rows={qrCode(setup.uri)}
        onCode={async () => undefined}
        onClose={() => undefined}
      />
    );
    expect(html).toContain('aria-label="QR Code for the Authenticator App"');
    expect(html).toMatch(/<path d="M\d/);
    expect(html).toContain("JBSW Y3DP EHPK 3PXP");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).not.toContain("http");
  });

  test("an HTTPS setup URI leaves only the manual authenticator key", () => {
    const html = renderToString(
      <AppDialog
        open
        setup={{ secret: "JBSWY3DPEHPK3PXP", uri: "https://example.invalid/setup" }}
        onCode={async () => undefined}
        onClose={() => undefined}
      />
    );
    expect(html).toContain("JBSW Y3DP EHPK 3PXP");
    expect(html).not.toContain("Open in Authenticator App");
    expect(html).not.toContain("https://example.invalid/setup");
  });

  test("recovery codes are shown once with copy, download and a warning", () => {
    const html = renderToString(
      <CodesDialog
        open
        account={account}
        codes={["ABCDE-FGHJK", "KLMNP-QRSTV"]}
        onClose={() => undefined}
      />
    );
    expect(html).toContain("ABCDE-FGHJK");
    expect(html).toContain("KLMNP-QRSTV");
    expect(html).toContain("Shown only now.");
    expect(html).toContain("Copy");
    expect(html).toContain("Download as a File");
  });

  test("a change asks for a code or a key, and once more after a step-up", () => {
    const first = renderToString(
      <ProofDialog
        open
        again={false}
        code
        recovery
        onKey={async () => ({ code: "unused" })}
        onProof={() => undefined}
        onCancel={() => undefined}
      />
    );
    expect(first).toContain("Confirm it&#x27;s you");
    expect(first).toContain("Use a Security Key");
    expect(first).toContain("Use a Recovery Code");
    const again = renderToString(
      <ProofDialog
        open
        again
        code
        recovery={false}
        onProof={() => undefined}
        onCancel={() => undefined}
      />
    );
    expect(again).toContain("Confirm once more");
    expect(again).toContain("next code");
    expect(again).not.toContain("Use a Security Key");
  });
});
