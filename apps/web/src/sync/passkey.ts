// Passkey sign-in (rsauth ADR-015): one ceremony from `POST /api/auth/passkey/begin` to
// `/finish`, asked with a button or from the username field's autofill. The browser's options
// name no account, and the assertion goes back without extension results, so no PRF output
// leaves the device.

import { passkeyBegin, passkeyFinish, type SignIn } from "@web/sync/auth";
import type { Fetch } from "@web/sync/types";
import { type KeyRequest, signInKey } from "@web/sync/webauthn";

/** A ceremony is refreshed this long before the server's 5 minutes end. */
const MARGIN_MS = 30_000;

/**
 * Signs in with a passkey: starts a ceremony, asks the browser, and finishes with the assertion.
 * With `mediation: "conditional"` the browser waits until a passkey is picked in the autofill;
 * `signal` stops the wait (`Cancelled`). A ceremony about to end is started again, so autofill
 * keeps working on a page left open.
 */
export async function passkeySignIn(
  url: string,
  request: KeyRequest = {},
  fetcher?: Fetch,
  now: () => number = Date.now
): Promise<SignIn> {
  for (;;) {
    const started = await passkeyBegin(url, fetcher);
    const left = Date.parse(started.expiresAt) - now() - MARGIN_MS;
    const stop = new AbortController();
    let refresh = false;
    const outer = () => stop.abort();
    request.signal?.addEventListener("abort", outer, { once: true });
    if (request.signal?.aborted) stop.abort();
    const timeout =
      request.mediation === "conditional" && Number.isFinite(left)
        ? setTimeout(
            () => {
              refresh = true;
              stop.abort();
            },
            Math.max(left, 0)
          )
        : undefined;
    try {
      const credential = await signInKey(started.options, { ...request, signal: stop.signal });
      return await passkeyFinish(url, started.token, credential, fetcher);
    } catch (caught) {
      // Only the refresh of a ceremony about to end starts again; every other failure ends.
      const cancelled = caught instanceof Error && caught.name === "Cancelled";
      if (!refresh || !cancelled || request.signal?.aborted) throw caught;
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", outer);
    }
  }
}
