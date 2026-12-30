// The recovery and approval pages: what they make of the link and the failures, and what they show.

import { afterEach, describe, expect, rstest, test } from "@rstest/core";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { CallbackView } from "@web/routes/auth/callback";
import { EmailLinkView } from "@web/routes/auth/email";
import { RecoverView, read, failure as recoverFailure } from "@web/routes/auth/recover";
import {
  type Choice,
  failure,
  methodLabel,
  OTHER,
  preselect,
  SignupView,
} from "@web/routes/auth/signup";
import { AuthError, type Review } from "@web/sync/auth";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

const UI = {} as Ui;
const SERVER = "https://tasks.example.com";

function render(node: ReactNode): string {
  return renderToString(
    <MemoryRouter>
      <UiContext.Provider value={UI}>{node}</UiContext.Provider>
    </MemoryRouter>
  );
}

test("refused re-sign-ins offer to add a separate Taskies account", () => {
  const failure = {
    step: "failed" as const,
    message: "Sign in as Alice Owner to reconnect Work.",
    separate: true,
  };
  for (const html of [
    render(<CallbackView progress={failure} />),
    render(<EmailLinkView state={failure} onContinue={() => undefined} />),
  ]) {
    expect(html).toContain("Alice Owner");
    expect(html).toContain("Original Account Required");
    expect(html).toContain(">Add Separate Account</a>");
    expect(html).toContain('?add=taskies"');
  }
});

const WAITING = { server: SERVER, email: "jane@example.com", expiresAt: 1 };

describe("recover page", () => {
  afterEach(() => {
    rstest.unstubAllGlobals();
  });

  test("reads the link against the recovery this browser waits for", async () => {
    expect(await read(null, WAITING, null)).toMatchObject({ step: "failed" });
    expect(await read("tok", null, WAITING.server)).toMatchObject({ step: "failed" });
    expect(await read("tok", WAITING, WAITING.server)).toEqual({ step: "ready", waiting: WAITING });
    expect(await read("tok", WAITING, "https://different.example")).toMatchObject({
      step: "failed",
    });
    const lost = await read("tok", null, WAITING.server);
    expect(lost.step === "failed" && lost.message).toContain("browser where you asked");
  });

  test("a clean browser checks only its own public setup without sending the proof", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return Response.json({
        data: {
          needsSetup: false,
          accessTokenChoice: false,
          emailCaptcha: false,
          endToEndByDefault: false,
          administratorMfaReset: false,
          administratorPasswordEnrollment: false,
          passwordMinLength: 18,
          registration: "off",
          methods: ["password", "email"],
          passwordRecovery: true,
        },
      });
    });
    const state = await read("test-proof", null, SERVER, SERVER);
    expect(state).toEqual({ step: "ready", waiting: { server: SERVER, passwordMinLength: 18 } });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${SERVER}/api/auth/setup`);
    expect(requests[0]?.init).toMatchObject({ method: "GET", redirect: "error" });
    expect(requests[0]?.init.body).toBeUndefined();
    const html = render(<RecoverView state={state} onSubmit={() => undefined} />);
    expect(html).toContain("your account on tasks.example.com");
    expect(html).not.toContain("test-proof");
    expect(html).not.toContain("@");
  });

  test("a pending recovery wins and an unknown sender never selects a server", async () => {
    const request = rstest.fn();
    rstest.stubGlobal("fetch", request);
    const remote = "https://sync.example.com";
    const pending = { ...WAITING, server: remote };
    expect(await read("proof", pending, remote, SERVER)).toEqual({
      step: "ready",
      waiting: pending,
    });
    expect(await read("proof", pending, SERVER, SERVER)).toMatchObject({ step: "failed" });
    for (const sender of [
      null,
      remote,
      `${SERVER}:8443`,
      `${SERVER}/api`,
      "http://tasks.example.com",
    ]) {
      expect(await read("proof", null, sender, SERVER)).toMatchObject({ step: "failed" });
    }
    expect(await read(null, null, SERVER, SERVER)).toMatchObject({ step: "failed" });
    expect(request).not.toHaveBeenCalled();
  });

  test("disabled recovery, initial setup, and offline checks never offer enrollment", async () => {
    for (const [needsSetup, passwordRecovery] of [
      [false, false],
      [true, true],
    ]) {
      rstest.stubGlobal("fetch", async () =>
        Response.json({
          data: {
            needsSetup,
            passwordMinLength: 15,
            registration: "off",
            methods: ["password"],
            passwordRecovery,
          },
        })
      );
      expect(await read("proof", null, SERVER, SERVER)).toMatchObject({ step: "failed" });
    }
    rstest.stubGlobal("fetch", async () => {
      throw new Error("Offline");
    });
    const state = await read("proof", null, SERVER, SERVER);
    expect(state).toMatchObject({ step: "failed", retry: true });
    const html = render(
      <RecoverView state={state} onRetry={() => undefined} onSubmit={() => undefined} />
    );
    expect(html).toContain("Try Again");
    expect(html).not.toContain("New Password");
  });

  test("a spent link says so", () => {
    expect(recoverFailure(new AuthError("x", 401, "INVALID_CODE"))).toContain("used, expired");
    expect(recoverFailure(new Error("Offline."))).toBe("Offline.");
  });

  test("shows the new password form, never redeeming on load", () => {
    const html = render(
      <RecoverView state={{ step: "ready", waiting: WAITING }} onSubmit={() => undefined} />
    );
    expect(html).toContain("Taskies | Recover Password");
    expect(html).toContain('<meta name="referrer" content="no-referrer"/>');
    expect(html).toContain("j***@example.com");
    expect(html).toContain("Change password");
    expect(html).not.toContain("jane@example.com");
  });

  test("shows the success and a link to settings", () => {
    const html = render(
      <RecoverView
        state={{
          step: "done",
          username: "jane",
          note: "Codes can still sign in.",
          contentNeedsKey: true,
        }}
        onSubmit={() => undefined}
      />
    );
    expect(html).toContain("Password changed");
    expect(html).toContain("Codes can still sign in.");
    expect(html).toContain("Encrypted data requires an existing unlock method");
    expect(html).not.toContain("Your encrypted data stays in place.");
    expect(html).toContain("Go to settings");
  });
});

const REVIEW: Review = {
  user: { id: "u1", username: "jane", displayName: "Jane Doe", pending: true },
  verdict: "approve",
  method: "oidc",
  email: "jane@example.com",
  emailVerified: false,
  note: "I am on the team.",
  requestedAt: "2026-12-01T10:00:00Z",
  expiresAt: "2026-12-08T10:00:00Z",
};

describe("signup page", () => {
  const one: Choice[] = [{ id: "a1", name: "Work", url: SERVER }];

  test("preselects the only account, otherwise asks", () => {
    expect(preselect(one)).toBe("a1");
    expect(preselect([])).toBe(OTHER);
    expect(preselect([...one, { id: "a2", name: "Home", url: "https://home.example.com" }])).toBe(
      ""
    );
  });

  test("maps the server's answers to what the administrator does next", () => {
    expect(failure(new AuthError("x", 401, "INVALID_CODE"))).toBe(
      "This link is used, expired, or unknown."
    );
    const signIn =
      "Sign in to this server as an administrator in Settings, then open the link again.";
    expect(failure(new AuthError("x", 401, "UNAUTHORIZED"))).toBe(signIn);
    expect(failure(new AuthError("x", 403, "FORBIDDEN"))).toBe(signIn);
    expect(failure(new AuthError("Down.", 500))).toBe("Down.");
  });

  test("names the sign-in methods", () => {
    expect(methodLabel("password")).toBe("Password");
    expect(methodLabel("email")).toBe("Email code");
    expect(methodLabel("passkey")).toBe("passkey");
  });

  test("the choice lists accounts and another server", () => {
    const html = render(
      <SignupView
        state={{ step: "choose" }}
        choices={one}
        onLook={() => undefined}
        onDecide={() => undefined}
        onBack={() => undefined}
      />
    );
    expect(html).toContain("Taskies | Account Request");
    expect(html).toContain("Work (tasks.example.com)");
    expect(html).toContain("Another server");
    expect(html).toContain("Show the request");
  });

  test("the review shows the request and one button for the link's verdict", () => {
    const view = (review: Review) =>
      render(
        <SignupView
          state={{ step: "review", review, server: SERVER }}
          choices={one}
          onLook={() => undefined}
          onDecide={() => undefined}
          onBack={() => undefined}
        />
      );
    const approve = view(REVIEW);
    expect(approve).toContain("Jane Doe");
    expect(approve).toContain("jane");
    expect(approve).toContain("OpenID Connect");
    expect(approve).toContain("jane@example.com (not verified)");
    expect(approve).toContain("I am on the team.");
    expect(approve).toContain(">Approve<");
    expect(approve).not.toContain(">Reject<");
    const reject = view({ ...REVIEW, verdict: "reject", emailVerified: true });
    expect(reject).toContain(">Reject<");
    expect(reject).toContain("deletes this account");
    expect(reject).not.toContain("not verified");
  });

  test("shows the outcome after the decision", () => {
    const html = render(
      <SignupView
        state={{ step: "done", decision: { user: REVIEW.user, verdict: "approve" } }}
        choices={one}
        onLook={() => undefined}
        onDecide={() => undefined}
        onBack={() => undefined}
      />
    );
    expect(html).toContain("Approved.");
    expect(html).toContain("Go to settings");
  });
});
