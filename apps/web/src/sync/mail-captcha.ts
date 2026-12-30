import { authRoutes, emailCaptchaResponseSchema } from "@rsauth/contracts";
import { AuthError, call } from "@web/sync/auth";
import { z } from "zod";
import "altcha/external";
import "altcha/altcha.css";

const ALGORITHM = "PBKDF2/SHA-256";
const parameters = emailCaptchaResponseSchema.shape.parameters;
// Account servers choose the challenge. Limit each attempt to RSAuth's work and sizes.
const challengeSchema = emailCaptchaResponseSchema.extend({
  parameters: parameters.extend({
    algorithm: z.literal(ALGORITHM),
    cost: parameters.shape.cost.max(5_000),
    keyLength: z.literal(32),
    keyPrefix: z.string().regex(/^[0-9a-f]{2}$/),
    nonce: z.string().regex(/^[0-9a-f]{32}$/),
    salt: z.string().regex(/^[0-9a-f]{32}$/),
  }),
  signature: z.string().regex(/^[0-9a-f]{64}$/),
});

globalThis.$altcha.algorithms.set(
  ALGORITHM,
  () => new Worker(new URL("./mail-captcha-worker.ts", import.meta.url), { type: "module" })
);

export async function verifyMailCaptcha(url: string): Promise<string> {
  const challenge = await call(challengeSchema, url, `/api${authRoutes.emailCaptcha}`);
  const widget = document.createElement("altcha-widget");
  widget.hidden = true;
  document.body.append(widget);
  try {
    // The custom element connects in a microtask. Use Taskies' validated request instead of
    // letting a challenge from an account server configure any further widget requests.
    await Promise.resolve();
    await widget.configure({
      challenge,
      disableAutoFocus: true,
      humanInteractionSignature: false,
      timeout: 20_000,
      workers: Math.min(4, navigator.hardwareConcurrency),
    });
    const result = await widget.verify();
    if (result?.payload) return result.payload;
    throw new AuthError("Couldn’t complete the security check. Try sending the email again.", 0);
  } finally {
    widget.remove();
  }
}
