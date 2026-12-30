// The request for approval after a sign-in that returned a pending account, and the password
// recovery steps. Components render to strings; the logic they call is tested directly.

import { describe, expect, test } from "@rstest/core";
import { PasswordRecovery } from "@web/components/Accounts/PasswordRecovery";
import { ask, SignupRequest } from "@web/components/Accounts/SignupRequest";
import { renderToString } from "react-dom/server";

const SERVER = "https://tasks.example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recorder(response: Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return response;
  };
  return { calls, fetcher };
}

function form(method: "password" | "oidc" | "email", done = false): string {
  return renderToString(
    <SignupRequest
      server={SERVER}
      token="t"
      method={method}
      done={done}
      action={<button type="button">Continue</button>}
    />
  );
}

describe("signup request form", () => {
  test("asks for an address and a note, with send and skip", () => {
    const html = form("password");
    expect(html).toContain("Email for the Answer");
    expect(html).toContain("Who You Are and Why You Want an Account");
    expect(html).toContain('maxLength="1000"');
    expect(html).toContain("Ask for Approval");
    expect(html).toContain("Skip");
  });

  test("hides the address when the sign-in was by email", () => {
    const html = form("email");
    expect(html).not.toContain("Email for the Answer");
    expect(html).toContain("Who You Are and Why You Want an Account");
  });

  test("after sending or skipping it shows the notice and the next action", () => {
    const html = form("password", true);
    expect(html).toContain("waits for an administrator");
    expect(html).toContain("Continue");
    expect(html).not.toContain("Ask for Approval");
  });

  test("ask sends the request with the pending token", async () => {
    const { calls, fetcher } = recorder(json({ data: {} }));
    await ask(SERVER, "pending", { email: "jane@example.com", note: "Hi" }, fetcher);
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/signup`);
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe("Bearer pending");
  });

  test("ask treats 404 as a server that takes no requests", async () => {
    const { fetcher } = recorder(json({ error: "Not found" }, 404));
    await expect(ask(SERVER, "pending", {}, fetcher)).resolves.toBeUndefined();
  });

  test("ask passes other failures on", async () => {
    const { fetcher } = recorder(json({ error: "Too long", field: "note" }, 400));
    await expect(ask(SERVER, "pending", { note: "x" }, fetcher)).rejects.toThrow("Too long");
  });
});

describe("password recovery steps", () => {
  function steps(initial?: Parameters<typeof PasswordRecovery>[0]["initial"]): string {
    return renderToString(
      <PasswordRecovery
        passwordMinLength={18}
        emailCaptcha={false}
        url={SERVER}
        onBack={() => undefined}
        initial={initial}
      />
    );
  }

  test("starts with the address", () => {
    const html = steps();
    expect(html).toContain("Email Address");
    expect(html).toContain("Enter your verified account email address.");
    expect(html).toContain("Send Recovery Email");
    expect(html).toContain("Back to Sign In");
  });

  function codeStep(age: number, lifetime: number) {
    const sentAt = Date.now() - age * 1000;
    return steps({
      step: "code",
      email: "jane@example.com",
      delivery: { request: "request-1", sentAt, expiresAt: sentAt + lifetime * 1000 },
    });
  }

  test("the code step masks the address and shows the server's lifetime before resend", () => {
    const html = codeStep(0, 420);
    expect(html).toContain("Check Your Email");
    expect(html).toContain("If the address is eligible");
    expect(html).toContain("j***@example.com");
    expect(html).not.toContain("jane@example.com");
    expect(html).toContain(SERVER);
    expect(html).toContain("Recovery Code");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("The code expires in about 7 min.");
    expect(html).toMatch(/<button[^>]* disabled="">Resend in \d+s<\/button>/);
    expect(html).toContain("Use Another Address");
    expect(html).toContain("Back to Sign In");
  });

  test("resend becomes available after the shared delay even before expiry", () => {
    const html = codeStep(30, 120);
    expect(html).toMatch(/<button[^>]*>Resend Email<\/button>/);
    expect(html).not.toContain("disabled");
    expect(html).toContain("The code expires in about 2 min.");
  });

  test("an expired code cannot be submitted, and the address can still request another email", () => {
    const html = codeStep(90, 90);
    expect(html).toContain("The code has expired. Request a new email.");
    expect(html).toMatch(/<button[^>]* disabled="">Continue<\/button>/);
    expect(html).toContain("Resend Email");
    expect(html).not.toMatch(/<button[^>]* disabled="">Resend Email/);
  });

  test("the password step asks twice with at least the server’s configured minimum", () => {
    const html = steps({ step: "password", redeemed: { enrollment: "e", passkeysEnded: 0 } });
    expect(html).toContain("New Password");
    expect(html).toContain("Repeat the New Password");
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('minLength="18"');
    expect(html).toContain("Cancel");
  });

  test("the last step sends the person back to sign in", () => {
    const html = steps({
      step: "done",
      username: "jane",
      note: "Codes can still sign in.",
      contentNeedsKey: false,
    });
    expect(html).toContain("Password changed. Sign in with it.");
    expect(html).toContain("Codes can still sign in.");
    expect(html).toContain("Your encrypted data stays in place.");
    expect(html).not.toContain("stale password slot");
    expect(html).toContain("Sign In");
  });
});
