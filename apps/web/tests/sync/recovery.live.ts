// Opt in via tests/support/recovery-server.sh only. No developer account, mail, or API is used.
import { setTimeout as pause } from "node:timers/promises";
import { emailCaptchaResponseSchema } from "@rsauth/contracts";
import { afterAll, beforeAll, describe, expect, rstest, test } from "@rstest/core";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { totp } from "@test/recovery-authenticator";
import { completeLink, origin, serveRecovery } from "@test/recovery-browser";
import { MemoryStore } from "@web/store/memory";
import { adminClient } from "@web/sync/admin";
import {
  AuthError,
  beginTotp,
  confirmMailed,
  confirmPassword,
  enroll,
  failed,
  finishTotp,
  forgotPassword,
  isStep,
  mailConfirmation,
  mfaStatus,
  newCodes,
  register,
  resetPassword,
  setupStatus,
  signedInUser,
  signIn,
  verifyCode,
  wipe,
} from "@web/sync/auth";
import { Sync } from "@web/sync/engine";
import { TaskiesAdapter } from "@web/sync/taskies";
import { Workspace } from "@web/workspace/workspace";
import { pbkdf2, solveChallenge } from "altcha/lib";

const setupToken = process.env.TASKIES_RECOVERY_SETUP;
const inbox = "http://127.0.0.1:5593/api/v1";
rstest.setConfig({ testTimeout: 120_000 });

async function mail(email: string, purpose: "change" | "recover", after?: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { messages } = await (await fetch(`${inbox}/messages`)).json();
    for (const message of messages) {
      if (message.ID === after || message.To[0]?.Address !== email) continue;
      const { Text } = await (await fetch(`${inbox}/message/${message.ID}`)).json();
      const lines = String(Text).split(/\r?\n/);
      const link = lines.find((line) => line.startsWith(`${origin}/auth/recover?`));
      if ((purpose === "recover") === Boolean(link) && lines[2]) {
        return { id: message.ID as string, code: lines[2], link };
      }
    }
    await pause(100);
  }
  throw new Error(`Missing SMTP delivery for ${purpose}`);
}

// Assert a category only. Test failure diffs must never print full auth responses.
async function refused(operation: Promise<unknown>, reason: string | number) {
  try {
    await operation;
  } catch (error) {
    expect(
      typeof reason === "number"
        ? error instanceof AuthError && error.status === reason
        : failed(error, reason)
    ).toBe(true);
    return;
  }
  throw new Error(`Expected refusal (${reason})`);
}

// Open an empty client for every sign-in, including a fresh in-memory key store.
async function device(session: string) {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store, Date.now);
  const keys = new Map<string, string>();
  const sync = await Sync.open(
    workspace,
    store,
    { taskies: new TaskiesAdapter(fetch) },
    {
      keys: {
        async load(account) {
          return keys.get(account.id);
        },
        async save(account, key) {
          keys.set(account.id, key);
        },
        async remove(account) {
          keys.delete(account.id);
        },
      },
    }
  );
  const { id } = await sync.addAccount(
    { kind: "taskies", name: "Tasks", url: origin, order: 0 },
    session
  );
  await workspace.setHomeAccount(id);
  const synced = async () => {
    await sync.runAll(true);
    expect(sync.getState().status[id]?.status).toBe("synced");
    expect(sync.pending(id)).toBe(0);
  };
  return { id, sync, workspace, synced };
}

async function requestRecovery(email: string, method: string) {
  const ask = async (address: string) => {
    let status: number | undefined;
    const result = await forgotPassword(
      origin,
      { email: address, captcha: await captchaAnswer() },
      async (url, init) => {
        const headers = new Headers(init?.headers);
        // The fixture proxy closes this connection. Avoid reusing a socket whose FIN is in flight.
        headers.set("connection", "close");
        const reply = await fetch(url, { ...init, headers });
        status = reply.status;
        return reply;
      }
    );
    expect(status).toBe(202);
    return result;
  };
  const unknown = await ask(`unknown${method}@example.test`);
  let outcome = await ask(email);
  expect(outcome.expiresInSecs).toBe(unknown.expiresInSecs);
  expect(outcome.request === unknown.request).toBe(false);
  const current = await mail(email, "recover");
  if (method === "code") {
    // Resending keeps the previous mail valid. The newest handle can redeem either code.
    outcome = await ask(email);
    expect(outcome.expiresInSecs).toBe(unknown.expiresInSecs);
    await mail(email, "recover", current.id);
  }
  if (!current.link) throw new Error("No recovery URL in the message");
  const url = new URL(current.link);
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  if (!token) throw new Error("Missing link proof");
  return { code: current.code, url, token, request: outcome.request };
}

async function captchaAnswer() {
  const response = await fetch(`${origin}/api/auth/email/captcha`);
  if (!response.ok) throw new Error("The CAPTCHA fixture could not obtain a challenge");
  const challenge = emailCaptchaResponseSchema.parse(await response.json());
  const { deriveKey } = pbkdf2;
  const solution = await solveChallenge({ challenge, deriveKey });
  if (!solution) throw new Error("The CAPTCHA fixture did not complete verification");
  return Buffer.from(JSON.stringify({ challenge, solution })).toString("base64");
}

async function account(method: string) {
  const username = `recover${method}`,
    email = `${username}@example.test`;
  const password = crypto.randomUUID(),
    next = crypto.randomUUID();
  const registered = await register(origin, {
    username,
    displayName: username,
    password,
    setupToken: (await setupStatus(origin)).needsSetup ? setupToken : undefined,
  });

  const session = registered.outcome.token;
  await confirmPassword(origin, session, password);
  await mailConfirmation(origin, session, email);
  await confirmMailed(origin, session, (await mail(email, "change")).code);
  expect((await signedInUser(origin, session)).email).toBe(email);

  return { username, email, password, next, registered, session };
}

async function challenge(username: string, password: string) {
  const fresh = await signIn(origin, { username, password });
  wipe(fresh);
  if (!isStep(fresh.outcome)) throw new Error("Recovery failed to retain the second factor");
  expect(fresh.outcome.status).toBe("mfa_required");
  expect(fresh.outcome.factors).toContain("totp");
  return fresh.outcome.challenge;
}

if (!setupToken) {
  throw new Error("Start the live recovery suite with tests/support/recovery-server.sh");
}

describe("Real password recovery", () => {
  let web: Awaited<ReturnType<typeof serveRecovery>>;
  const operatorPassword = crypto.randomUUID();
  beforeAll(async () => {
    await Promise.all([loadTestDomain(), loadTestCrypto()]);
    web = await serveRecovery();
    expect((await setupStatus(origin)).passwordRecovery).toBe(true);
    const administrator = await register(origin, {
      username: "recoveryoperator",
      displayName: "Recovery Operator",
      password: operatorPassword,
      setupToken,
    });
    wipe(administrator);
  });
  afterAll(() => web?.close());

  for (const method of ["code", "link"]) {
    test(`${method} resets through SMTP and OPAQUE and requires a new sign-in`, async () => {
      const { username, email, password, next, registered, session } = await account(method);
      // Code covers a device-only vault. The real browser covers a server-readable one.
      const phrase = crypto.randomUUID();
      const first = await device(session);
      const project = await first.workspace.addProject({ name: "Garden", account: first.id });
      const task = await first.workspace.addTask({
        projectId: project.id,
        title: "Prune roses",
        notes: "Before the first frost 🌱",
      });
      await first.synced();
      if (method === "code") {
        await first.sync.replaceKey(first.id, await first.sync.prepareKey(first.id, phrase));
        await first.sync.addPassword(first.id, registered.exportKey);
        await first.synced();
      }
      wipe(registered);
      first.sync.stop();

      const { code, token, url, request } = await requestRecovery(email, method);
      if (method === "code") {
        const { enrollment } = await resetPassword(origin, { email, code, request });
        await refused(signedInUser(origin, session), 401);
        await refused(
          enroll(origin, enrollment, next, async () => {
            throw new TypeError("Offline");
          }),
          0
        );
        const result = await enroll(origin, enrollment, next);
        expect(result.contentNeedsKey).toBe(true);
        expect(result.username).toBe(username);
      } else {
        await completeLink(url, next, web.resets);
      }
      await refused(resetPassword(origin, { token }), "INVALID_CODE");
      await refused(resetPassword(origin, { email, code, request }), "INVALID_CODE");
      await refused(signedInUser(origin, session), 401);
      await refused(signIn(origin, { username, password }), "INVALID_CREDENTIALS");
      const fresh = await signIn(origin, { username, password: next });

      if (isStep(fresh.outcome)) throw new Error("Unexpected MFA");
      expect((await signedInUser(origin, fresh.outcome.token)).email).toBe(email);
      const second = await device(fresh.outcome.token);
      if (method === "code") {
        expect(second.sync.getState().status[second.id]?.status).toBe("locked");
        expect(second.workspace.task(task.id)).toBeUndefined();
        expect(await second.sync.unlockPassword(second.id, fresh.exportKey)).toBe("stale");
        await second.sync.unlock(second.id, phrase);
      }
      wipe(fresh);
      await second.synced();
      expect(second.workspace.task(task.id)).toMatchObject({
        title: task.title,
        notes: task.notes,
        projectId: project.id,
      });
      second.sync.stop();
    });
  }

  test("administrator enrollment retains only-devices records and explains how to unlock them", async () => {
    const operator = await signIn(origin, {
      username: "recoveryoperator",
      password: operatorPassword,
    });
    wipe(operator);
    if (isStep(operator.outcome)) throw new Error("Unexpected administrator MFA");
    const manager = adminClient(origin, operator.outcome.token);
    expect((await manager.self()).role).toBe("administrator");
    const { registered, session, username, password, next } = await account("admin");
    const first = await device(session);
    const project = await first.workspace.addProject({ name: "Garden", account: first.id });
    const notes = "Keep this note through administrator recovery";
    const task = await first.workspace.addTask({
      projectId: project.id,
      title: "Water plants",
      notes,
    });
    await first.synced();
    const phrase = crypto.randomUUID();
    await first.sync.replaceKey(first.id, await first.sync.prepareKey(first.id, phrase));
    await first.synced();
    wipe(registered);
    first.sync.stop();

    const user = await signedInUser(origin, session);
    await confirmPassword(origin, operator.outcome.token, operatorPassword);
    const { enrollment } = await manager.resetPassword(user.id);
    const link = new URL("/auth/enroll", origin);
    link.hash = new URLSearchParams({ server: origin, token: enrollment }).toString();
    await completeLink(link, next, web.enrollments);
    await refused(enroll(origin, enrollment, next), "VALIDATION_ERROR");
    await refused(signedInUser(origin, session), 401);
    await refused(signIn(origin, { username, password }), "INVALID_CREDENTIALS");

    const fresh = await signIn(origin, { username, password: next });
    wipe(fresh);
    if (isStep(fresh.outcome)) throw new Error("Unexpected account MFA");
    const second = await device(fresh.outcome.token);
    expect(second.sync.getState().status[second.id]?.status).toBe("locked");
    expect(second.workspace.task(task.id)).toBeUndefined();
    await second.sync.unlock(second.id, phrase);
    await second.synced();
    expect(second.workspace.task(task.id)).toMatchObject({ projectId: project.id, notes });
    second.sync.stop();
  });

  test("password recovery retains MFA and each second-factor recovery code works once", async () => {
    const { email, registered, session, username, password, next } = await account("factor");
    wipe(registered);
    await confirmPassword(origin, session, password);
    const { secret } = await beginTotp(origin, session);
    // Follow the shared fixture's consecutive slots using the newly enrolled test factor.
    const slot = Math.floor(Date.now() / 30_000);
    await finishTotp(origin, session, totp(secret, slot - 1));
    const codes = await newCodes(origin, session, { code: totp(secret, slot) });
    expect(codes.length).toBeGreaterThan(1);
    const { code, request } = await requestRecovery(email, "factor");
    const { enrollment } = await resetPassword(origin, { email, code, request });
    await enroll(origin, enrollment, next);
    await refused(signedInUser(origin, session), 401);
    const first = await verifyCode(origin, await challenge(username, next), codes[0]);
    expect((await mfaStatus(origin, first.token))?.recoveryCodes).toBe(codes.length - 1);
    const second = await challenge(username, next);
    await refused(verifyCode(origin, second, codes[0]), "INVALID_CODE");
    const signed = await verifyCode(origin, second, codes[1]);
    expect((await mfaStatus(origin, signed.token))?.recoveryCodes).toBe(codes.length - 2);
  });

  test("expired mail leaves the original session intact", async () => {
    const { email, registered, session } = await account("expiry");
    wipe(registered);
    const { code, token, request } = await requestRecovery(email, "expiry");
    // Wait for the public one-minute mail lifetime. No database edits or mock clock.
    await pause(62_000);
    await refused(resetPassword(origin, { email, code, request }), "INVALID_CODE");
    await refused(resetPassword(origin, { token }), "INVALID_CODE");
    expect((await signedInUser(origin, session)).email).toBe(email);
  }, 90_000);

  // This goes last because recovery shares RSAuth's client-wide email-start budget.
  test("recovery throttling carries the provider's retry delay", async () => {
    const email = "unknown-throttle@example.test";
    let accepted = false;
    let retryAfter = 0;
    // The fixture sets an email-start budget of 30, separate from the public route limit.
    for (let attempt = 0; attempt < 31; attempt++) {
      try {
        await forgotPassword(
          origin,
          { email, captcha: await captchaAnswer() },
          async (url, init) => {
            const response = await fetch(url, init);
            if (response.status === 429) retryAfter = Number(response.headers.get("retry-after"));
            return response;
          }
        );
      } catch (error) {
        expect(accepted && Number.isInteger(retryAfter) && retryAfter > 0).toBe(true);
        expect(
          error instanceof AuthError &&
            error.status === 429 &&
            error.code === "RATE_LIMITED" &&
            error.wait === retryAfter
        ).toBe(true);
        return;
      }
      accepted = true;
    }
    throw new Error("The disposable recovery endpoint did not return a retry delay.");
  });
});
