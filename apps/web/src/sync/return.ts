// OpenID Connect sign-in in the Tauri apps (RFC 8252, `docs/sync.md`, "OpenID Connect in the
// apps"): the provider opens in the system browser, never in the app's web view, and its answer
// comes back to the app's callback route.
//
// - Desktop: a one-shot listener on `http://127.0.0.1:<port>/callback` (`apps/dap/src/oidc.rs`),
//   a loopback redirect URI that providers match on any port (RFC 8252 section 7.3).
// - Android and iOS: the server's page `<server>/api/oidc/app`, which opens the app link
//   `app.taskies:/oidc` (`apps/api/src/routes/oidc.rs`), since providers such as Authelia take
//   only `http` and `https` redirect URIs.
//
// PKCE keeps the code useless to anything else that catches the answer.

import { apiRoutes } from "@taskies/contracts";
import { log } from "@web/logging";
import { isMobile } from "@web/native";
import { baseUrl } from "@web/sync/auth";
import { CALLBACK_PATH } from "@web/sync/oidc";

/** The app link the phone apps register (`apps/apk`, `apps/ios` `tauri.conf.json`). */
export const APP_SCHEME = "app.taskies:";

/** The path of the desktop app's loopback redirect URI. */
export const LOOPBACK_PATH = "/callback";

/** The event the desktop app sends with the loopback request's URL. */
const RETURN_EVENT = "oidc-return";

/**
 * The redirect URI for this app: a fresh loopback listener on desktop, the page of the Taskies
 * server `server` on phones.
 */
export async function appRedirect(server: string, mobile = isMobile()): Promise<string> {
  if (mobile) return `${baseUrl(server)}${apiRoutes.oidcApp}`;
  const { invoke } = await import("@tauri-apps/api/core");
  const port = await invoke<number>("oidc_listen");
  return `http://127.0.0.1:${port}${LOOPBACK_PATH}`;
}

/** Opens `url` in the system browser. */
export async function openExternal(url: string): Promise<void> {
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

/**
 * The callback route with the provider's answer that `link` carries, or null when `link` is no
 * sign-in answer: `app.taskies:/oidc?...` (phones) or `http://127.0.0.1:<port>/callback?...`
 * (desktop).
 */
export function callbackRoute(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const phone =
    url.protocol === APP_SCHEME &&
    (url.pathname === "/oidc" || `${url.host}${url.pathname}` === "oidc");
  const desktop =
    url.protocol === "http:" && url.hostname === "127.0.0.1" && url.pathname === LOOPBACK_PATH;
  return phone || desktop ? `${CALLBACK_PATH}${url.search}` : null;
}

/** Whether the link that started the app was handled; read once per start. */
let launched = false;

/**
 * Calls `go` with the callback route whenever the browser hands a sign-in answer back, also the
 * one that started a phone app the system had closed. Returns a function that stops listening.
 */
export async function listenReturn(
  go: (route: string) => void,
  mobile = isMobile()
): Promise<() => void> {
  const take = (links: string[] | null | undefined) => {
    for (const link of links ?? []) {
      const route = callbackRoute(link);
      if (route) go(route);
    }
  };
  if (!mobile) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<string>(RETURN_EVENT, (event) => take([event.payload]));
  }
  const { getCurrent, onOpenUrl } = await import("@tauri-apps/plugin-deep-link");
  if (!launched) {
    launched = true;
    try {
      take(await getCurrent());
    } catch (error) {
      log("warn", "web.oidc.launch.failed", { error: String(error) });
    }
  }
  return onOpenUrl(take);
}
