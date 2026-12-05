// Light, dark, or follow the system. The choice lives in `localStorage`; `<html data-theme>`
// carries the resolved theme, which `main.css` maps to its colour variables. An inline script
// in `rsbuild.config.ts` applies a stored choice before the first paint.

export type Theme = "system" | "light" | "dark";

export const THEMES: readonly Theme[] = ["system", "light", "dark"];

export const THEME_KEY = "taskies.theme";

/** Reads a stored value; anything unknown reads as `system`. */
export function parseTheme(value: string | null | undefined): Theme {
  return value === "light" || value === "dark" ? value : "system";
}

/** The theme to show for a choice, given whether the system prefers dark. */
export function resolveTheme(theme: Theme, systemDark: boolean): "light" | "dark" {
  if (theme === "system") return systemDark ? "dark" : "light";
  return theme;
}

function systemDark(): boolean {
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

export function readTheme(): Theme {
  try {
    return parseTheme(globalThis.localStorage?.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

/** Shows `theme` on this page. */
export function applyTheme(theme: Theme): void {
  const root = globalThis.document?.documentElement;
  if (root) root.dataset.theme = resolveTheme(theme, systemDark());
}

/** Stores and shows `theme`. */
export function saveTheme(theme: Theme): void {
  try {
    if (theme === "system") globalThis.localStorage?.removeItem(THEME_KEY);
    else globalThis.localStorage?.setItem(THEME_KEY, theme);
  } catch {
    // Storage is blocked (some private windows): the theme still applies to this page.
  }
  applyTheme(theme);
}

/** Follows system changes while the choice is `system`; returns the unsubscribe function. */
export function watchSystem(theme: Theme): () => void {
  const query = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  if (!query || theme !== "system") return () => undefined;
  const listener = () => applyTheme(theme);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

/**
 * Shows the stored choice now and again whenever the system theme changes, so a later switch to
 * `system` follows it too; returns the unsubscribe function.
 */
export function followTheme(): () => void {
  applyTheme(readTheme());
  const query = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  if (!query) return () => undefined;
  const listener = () => applyTheme(readTheme());
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}
