// The Tauri apps (`apps/dap`, `apps/apk`, `apps/ios`): the same UI, with SQLite instead of IndexedDB and outbound HTTP
// through the app, so sync servers that send no CORS headers (most CalDAV servers) still work.

import type { Store } from "@web/store/types";

/** True inside the Tauri apps, false in a browser. */
export function isNative(): boolean {
  return Boolean((globalThis as { isTauri?: boolean }).isTauri);
}

/** True in the Android and iOS apps. */
export function isMobile(): boolean {
  return /Android|iPhone|iPad|iPod/.test(globalThis.navigator?.userAgent ?? "");
}

/** True in the Android app (home screen widgets, `docs/widgets.md`). */
export function isAndroid(): boolean {
  return /Android/.test(globalThis.navigator?.userAgent ?? "");
}

/** True in the Windows app, whose web view (WebView2) has WebAuthn (`docs/e2ee.md`). */
export function isWindows(): boolean {
  return /Windows/.test(globalThis.navigator?.userAgent ?? "");
}

/** The URL a `fetch` call asks for, whatever form its input takes. */
function target(input: RequestInfo | URL): URL | undefined {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(href, globalThis.location?.href);
  } catch {
    return undefined;
  }
}

/** Requests to other origins go through the app; the app's own files load as before. */
export function routeFetch(own: typeof fetch, app: typeof fetch, origin: string): typeof fetch {
  return async (input, init) => {
    const url = target(input);
    const outside = url && /^https?:$/.test(url.protocol) && url.origin !== origin;
    if (!outside) return own(input, init);
    const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (redirect !== "error") return app(input, init);
    // The native HTTP plugin uses maxRedirections rather than RequestInit.redirect.
    const options = { ...init, maxRedirections: 0 };
    const response = await app(input, options);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      throw new TypeError("The request was redirected.");
    }
    return response;
  };
}

/** Opens the SQLite store and routes outbound HTTP through the app. Call once at startup. */
export async function startNative(): Promise<Store> {
  const [{ NativeStore }, http] = await Promise.all([
    import("@web/store/native"),
    import("@tauri-apps/plugin-http"),
  ]);
  globalThis.fetch = routeFetch(
    globalThis.fetch.bind(globalThis),
    http.fetch,
    globalThis.location.origin
  );
  return NativeStore.open();
}
