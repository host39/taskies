// The sign-in screens render the methods the server offers, and the auth pages render without
// signing in on their own.

import { describe, expect, test } from "@rstest/core";
import { FakeKey, fakeBrowser } from "@test/authenticator";
import { EmailSignIn } from "@web/components/Accounts/EmailSignIn";
import { grouped, SecondStep } from "@web/components/Accounts/SecondStep";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { CallbackView } from "@web/routes/auth/callback";
import { EmailLinkView } from "@web/routes/auth/email";
import { type MfaStep, offersForward, type Setup } from "@web/sync/auth";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

const UI: Ui = {
  deleteRecords: () => undefined,
  today: "2026-12-05",
  openTask: () => undefined,
  quickAdd: () => undefined,
  editFilter: () => undefined,
  openSearch: () => undefined,
  showHelp: () => undefined,
  notify: () => undefined,
  run: async () => true,
};

const SERVER = "https://tasks.example.com";

const ALL: Setup = {
  needsSetup: false,
  accessTokenChoice: false,
  emailCaptcha: false,
  endToEndByDefault: false,
  passwordMinLength: 15,
  registration: "off",
  passwordRecovery: false,
  administratorPasswordEnrollment: false,
  administratorMfaReset: false,
  methods: ["password", "oidc", "email"],
  oidc: { name: "Authelia", issuer: "https://auth.example.com", clientId: "taskies" },
};

function render(node: ReactNode): string {
  return renderToString(
    <MemoryRouter>
      <UiContext.Provider value={UI}>{node}</UiContext.Provider>
    </MemoryRouter>
  );
}

function signIn(initial: Setup, keys = false, url = SERVER): string {
  const browser = keys ? fakeBrowser(new FakeKey("taskies")) : undefined;
  try {
    return render(
      <TaskiesSignIn
        url={url}
        intent={{ kind: "add", name: "" }}
        onToken={async () => undefined}
        onCancel={() => undefined}
        initial={initial}
        keys={keys}
      />
    );
  } finally {
    browser?.restore();
  }
}

describe("sign-in screen", () => {
  test("offers the portal only on a page of the server's own address", () => {
    const setup: Setup = { ...ALL, methods: ["forward"], oidc: undefined };
    expect(offersForward(setup, SERVER, SERVER)).toBe(true);
    expect(offersForward(setup, `${SERVER}/`, SERVER)).toBe(true);
    expect(offersForward(setup, SERVER, "https://other.example.com")).toBe(false);
    expect(offersForward(setup, SERVER, undefined)).toBe(false);
    expect(offersForward(ALL, SERVER, SERVER)).toBe(false);
    expect(signIn(setup)).toContain("This server offers no sign-in this app supports.");
  });

  test("shows a connection status before rendering any sign-in controls", () => {
    const html = render(
      <TaskiesSignIn
        url={SERVER}
        intent={{ kind: "add", name: "" }}
        onToken={async () => undefined}
        onCancel={() => undefined}
      />
    );
    expect(html).toContain('role="status"');
    expect(html).toContain("Checking Sign-In Options");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
  });

  test("offers every method the server reports", () => {
    const html = signIn(ALL);
    expect(html).toContain("Sign in with Authelia");
    expect(html).toContain("auth.example.com");
    expect(html).toContain("User Name");
    expect(html).toContain("Sign in with an email code instead");
    expect(html).not.toContain("Setup Token");
  });

  test("offers password recovery only for an existing password sign-in with recovery enabled", () => {
    const enabled = { ...ALL, passwordRecovery: true };
    expect(signIn(enabled)).toContain("Forgot password?");
    expect(signIn(ALL)).not.toContain("Forgot password?");
    expect(signIn({ ...enabled, needsSetup: true })).not.toContain("Forgot password?");
    expect(signIn({ ...enabled, methods: ["email"] })).not.toContain("Forgot password?");
    expect(signIn({ ...enabled, methods: ["oidc"] })).not.toContain("Forgot password?");
  });

  test("signs in to a linked app with its methods and never sets it up", () => {
    const linked = (initial: Setup) =>
      render(
        <TaskiesSignIn
          again
          app="Habits"
          url={SERVER}
          intent={{ kind: "link", account: "a1", app: "habits" }}
          onToken={async () => undefined}
          onCancel={() => undefined}
          initial={initial}
        />
      );
    const html = linked({ ...ALL, registration: "open" });
    expect(html).toContain("Sign in with Authelia");
    expect(html).toContain("Sign in with an email code instead");
    expect(html).toContain("User Name");
    expect(html).not.toContain("Create an account");
    const fresh = linked({ ...ALL, needsSetup: true });
    expect(fresh).toContain("Create the first account in Habits");
    expect(fresh).not.toContain("<input");
  });

  test("shows only the provider and email when passwords are off", () => {
    const html = signIn({ ...ALL, methods: ["oidc", "email"] });
    expect(html).toContain("Sign in with Authelia");
    expect(html).toContain("Email Me a Code");
    expect(html).not.toContain("User Name");
    expect(html).not.toContain("Use a password instead");
  });

  test("leaves out a provider the server does not enable", () => {
    const html = signIn({ ...ALL, methods: ["password"] });
    expect(html).not.toContain("Authelia");
    expect(html).not.toContain("email code");
  });

  test("asks for the setup token on a first run without passwords", () => {
    const html = signIn({ ...ALL, needsSetup: true, methods: ["oidc"] });
    expect(html).toContain("Set Up This Server");
    expect(html).toContain("Setup Token");
    expect(html).toContain("Sign in with Authelia");
  });

  test("offers a passkey and marks the username field for passkey autofill", () => {
    const html = signIn({ ...ALL, methods: ["password", "passkey"] }, true);
    expect(html).toContain("Sign in with a passkey");
    expect(html).toContain('autoComplete="username webauthn"');
  });

  test("never offers a passkey or autofill to another server", () => {
    const html = signIn({ ...ALL, methods: ["password", "passkey"] }, true, "https://team.example");
    expect(html).not.toContain("Sign in with a passkey");
    expect(html).not.toContain("username webauthn");
  });

  test("no passkey without the method, without WebAuthn, or on a first run", () => {
    const off = signIn({ ...ALL, methods: ["password"] }, true);
    expect(off).not.toContain("passkey");
    expect(off).toContain('autoComplete="username"');
    const app = signIn({ ...ALL, methods: ["password", "passkey"] }, false);
    expect(app).not.toContain("Sign in with a passkey");
    expect(app).not.toContain("webauthn");
    const fresh = signIn({ ...ALL, needsSetup: true, methods: ["password", "passkey"] }, true);
    expect(fresh).not.toContain("Sign in with a passkey");
  });

  test("a passkey-only server still offers its passkey", () => {
    const html = signIn({ ...ALL, methods: ["passkey"], oidc: undefined }, true);
    expect(html).toContain("Sign in with a passkey");
    expect(html).not.toContain("offers no sign-in this app supports");
  });

  test("says when the server offers nothing this app supports", () => {
    const html = signIn({ ...ALL, methods: ["microsoft"], oidc: undefined });
    expect(html).toContain("offers no sign-in this app supports");
  });

  test("the code step names the address and takes a one-time code", () => {
    const html = render(
      <EmailSignIn
        url="https://tasks.example.com"
        intent={{ kind: "add", name: "" }}
        onSession={async () => undefined}
        onStep={() => undefined}
        onCancel={() => undefined}
        emailCaptcha={false}
        initial={{
          email: "jane@example.com",
          delivery: { request: "request-1", sentAt: Date.now(), expiresAt: Date.now() + 60_000 },
        }}
      />
    );
    expect(html).toContain("jane@example.com");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("Use Another Address");
  });
});

const STEP: MfaStep = {
  status: "mfa_required",
  challenge: "challenge-1",
  factors: ["totp", "webauthn", "recovery_code"],
  expiresAt: "2027-01-01T00:00:00Z",
};

function second(step: MfaStep, keys: boolean): string {
  const browser = fakeBrowser(new FakeKey("taskies"));
  try {
    return render(
      <SecondStep
        url="https://tasks.example.com"
        accessTokenChoice={false}
        step={step}
        onSession={async () => undefined}
        onCancel={() => undefined}
        keys={keys}
        setup={{
          secret: "JBSWY3DPEHPK3PXP",
          uri: "otpauth://totp/Taskies:jane?secret=JBSWY3DPEHPK3PXP",
        }}
      />
    );
  } finally {
    browser.restore();
  }
}

describe("second sign-in step", () => {
  test("asks for a six-digit code with a numeric keyboard and offers the other factors", () => {
    const html = second(STEP, true);
    expect(html).toContain("authenticator app");
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("Use a Security Key");
    expect(html).toContain("Use a Recovery Code");
    expect(html).toContain("Start Over");
  });

  test("hides the security key where WebAuthn is missing, as in the desktop and phone apps", () => {
    expect(second(STEP, false)).not.toContain("Use a Security Key");
  });

  test("a key-only account signs in with the key; a recovery-only one asks for the code", () => {
    const key = second({ ...STEP, factors: ["webauthn"] }, true);
    expect(key).toContain("Use your security key");
    expect(key).not.toContain("one-time-code");
    const recovery = second({ ...STEP, factors: ["recovery_code"] }, true);
    expect(recovery).toContain("Recovery code");
    expect(recovery).toContain("ABCDE-FGHJK");
  });

  test("enrollment shows the setup key to type and a link for the app", () => {
    const html = second({ ...STEP, status: "mfa_enrollment_required", factors: [] }, true);
    expect(html).toContain("needs an authenticator app");
    expect(html).toContain("JBSW Y3DP EHPK 3PXP");
    expect(html).toContain('href="otpauth://totp/');
    expect(html).toContain("Confirm");
    expect(grouped("ABCDEFGHI")).toBe("ABCD EFGH I");
  });
});

describe("auth pages", () => {
  test("the link page asks before it signs in and sends no referrer", () => {
    const html = render(
      <EmailLinkView
        state={{
          step: "ready",
          waiting: {
            server: "https://tasks.example.com",
            email: "jane@example.com",
            intent: { kind: "add", name: "" },
            setup: false,
            expiresAt: 1,
          },
        }}
        onContinue={() => undefined}
      />
    );
    expect(html).toContain("Continue signing in");
    expect(html).toContain("tasks.example.com");
    expect(html).toContain("j***@example.com");
    expect(html).not.toContain("jane@example.com");
    expect(html).toContain('<meta name="referrer" content="no-referrer"/>');
    expect(html).toContain("Taskies | Continue Signing In");
  });

  test("the callback page shows progress, pending approval and failures", () => {
    expect(render(<CallbackView progress={{ step: "working" }} />)).toContain("Finishing sign-in");
    expect(
      render(<CallbackView progress={{ step: "pending", server: SERVER, token: "t" }} />)
    ).toContain("waits for an administrator");
    const failed = render(<CallbackView progress={{ step: "failed", message: "Refused." }} />);
    expect(failed).toContain("Refused.");
    expect(failed).toContain("Go to settings");
  });
});
