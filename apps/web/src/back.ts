// The Android back button (#52): back closes what is on top, then retraces the screens the person
// visited, then leaves the app from the home screen. Desktop and the browser are unchanged.

import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { log } from "@web/logging";
import { isAndroid, isNative } from "@web/native";
import path from "@web/routes/path";

/** What one press of back does. */
export type Step = "overlay" | "drawer" | "history" | "home" | "exit";

/** Where the app is when back is pressed. */
export type Place = {
  /** A popover, menu, dialog, or sheet is open. */
  overlay: boolean;
  /** The phone drawer (sidebar) is open. */
  drawer: boolean;
  /** React Router's index of this history entry; 0 or missing on the first screen. */
  index: number | undefined;
  /** The current path. */
  pathname: string;
};

/**
 * The top overlay closes first, then the drawer. With screens behind this one, back goes to the
 * previous one. A screen opened with nothing behind it (from a widget) goes to the home screen,
 * and back on the home screen leaves the app.
 */
export function step(place: Place): Step {
  if (place.overlay) return "overlay";
  if (place.drawer) return "drawer";
  if ((place.index ?? 0) > 0) return "history";
  if (place.pathname !== path.home && place.pathname !== path.today) return "home";
  return "exit";
}

/** The top open popover or dialog, the one a press of Escape would close. */
function overlay(): HTMLElement | null {
  const popovers = document.querySelectorAll<HTMLElement>(":popover-open");
  if (popovers.length > 0) return popovers[popovers.length - 1] ?? null;
  // A dialog opened from another dialog comes later in the page.
  const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  return dialogs[dialogs.length - 1] ?? null;
}

function close(element: HTMLElement): void {
  if (element instanceof HTMLDialogElement) {
    // `requestClose` fires `cancel` like Escape does; web views without it only have `close`.
    if (typeof element.requestClose === "function") element.requestClose();
    else element.close();
    return;
  }
  element.hidePopover();
}

/** What the app gives the back button: its drawer and its router. */
export type Handlers = {
  drawer: () => boolean;
  closeDrawer: () => void;
  back: () => void;
  home: () => void;
};

/**
 * Takes over the back button in the Android app. Returns a function that gives it back to the
 * system (Tauri then goes back in the web view's history).
 */
export function startBack(handlers: Handlers): () => void {
  if (!isNative() || !isAndroid()) return () => {};
  let stop: (() => void) | null = null;
  let stopped = false;
  onBackButtonPress(() => {
    const top = overlay();
    const next = step({
      overlay: top !== null,
      drawer: handlers.drawer(),
      index: (globalThis.history.state as { idx?: number } | null)?.idx,
      pathname: globalThis.location.pathname,
    });
    if (next === "overlay" && top) close(top);
    else if (next === "drawer") handlers.closeDrawer();
    else if (next === "history") handlers.back();
    else if (next === "home") handlers.home();
    else
      exit(0).catch((error: unknown) =>
        log("warn", "web.back.exit.failed", { error: String(error) })
      );
  })
    .then((listener) => {
      const remove = () => {
        listener
          .unregister()
          .catch((error: unknown) => log("warn", "web.back.stop.failed", { error: String(error) }));
      };
      if (stopped) remove();
      else stop = remove;
    })
    .catch((error: unknown) => log("warn", "web.back.start.failed", { error: String(error) }));
  return () => {
    stopped = true;
    stop?.();
  };
}
