import type { Fetch } from "@web/sync/types";

// The API can spend ten minutes on a transfer before sending its response.
export const TRANSFER_REQUEST_TIMEOUT_MS = 11 * 60_000;

/** A credential-bearing account request never follows a redirect, including in Tauri. */
export async function accountRequest(
  fetcher: Fetch,
  address: string,
  init: RequestInit,
  timeout = 30_000
): Promise<Response> {
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    /[\\\p{Cc}]/u.test(address)
  )
    throw new TypeError("Use the final secure server address.");
  const deadline = AbortSignal.timeout(timeout);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const options = { ...init, signal, redirect: "error", maxRedirections: 0 } as const;
  const response = await fetcher(address, options);
  signal.throwIfAborted();
  if (response.redirected || [301, 302, 303, 307, 308].includes(response.status)) {
    throw new TypeError("Use the final server address instead of a redirect.");
  }
  return response;
}
