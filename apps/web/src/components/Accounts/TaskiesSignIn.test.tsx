// The sign-in screens render the methods the server offers, and the auth pages render without
// signing in on their own.

import { describe, expect, test } from "@rstest/core";
import { EmailSignIn } from "@web/components/Accounts/EmailSignIn";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { CallbackView } from "@web/routes/auth/callback";
import { EmailLinkView } from "@web/routes/auth/email";
import type { Setup } from "@web/sync/auth";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

const UI: Ui = {
  today: "2026-12-05",
  openTask: () => undefined,
  quickAdd: () => undefined,
  editFilter: () => undefined,
  showHelp: () => undefined,
  run: async () => true,
};

const SERVER = "https://tasks.example.com";

const ALL: Setup = {
  needsSetup: false,
  registration: "off",
  passwordRecovery: false,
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

function signIn(initial: Setup): string {
  return render(
    <TaskiesSignIn
      url="https://tasks.example.com"
      intent={{ kind: "add", name: "" }}
      onToken={async () => undefined}
      onCancel={() => undefined}
      initial={initial}
    />
  );
}

describe("sign-in screen", () => {
  test("offers every method the server reports", () => {
    const html = signIn(ALL);
    expect(html).toContain("Sign in with Authelia");
    expect(html).toContain("User name");
    expect(html).toContain("Sign in with an email code instead");
    expect(html).not.toContain("Setup token");
  });

  test("shows only the provider and email when passwords are off", () => {
    const html = signIn({ ...ALL, methods: ["oidc", "email"] });
    expect(html).toContain("Sign in with Authelia");
    expect(html).toContain("Email me a code");
    expect(html).not.toContain("User name");
    expect(html).not.toContain("Use a password instead");
  });

  test("leaves out a provider the server does not enable", () => {
    const html = signIn({ ...ALL, methods: ["password"] });
    expect(html).not.toContain("Authelia");
    expect(html).not.toContain("email code");
  });

  test("asks for the setup token on a first run without passwords", () => {
    const html = signIn({ ...ALL, needsSetup: true, methods: ["oidc"] });
    expect(html).toContain("Set up this server");
    expect(html).toContain("Setup token");
    expect(html).toContain("Sign in with Authelia");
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
        onCancel={() => undefined}
        sentTo="jane@example.com"
      />
    );
    expect(html).toContain("jane@example.com");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("Use another address");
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
