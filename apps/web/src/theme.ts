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
  applyAccent(readAccent());
  const query = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  if (!query) return () => undefined;
  const listener = () => applyTheme(readTheme());
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

/** The accent colour: rose by default (stored as `red`), like the app icon. `main.css` maps each to its colours. */
export type Accent =
  | "red"
  | "orange"
  | "green"
  | "blue"
  | "indigo"
  | "purple"
  | "pink"
  | "graphite";

export const ACCENTS: readonly Accent[] = [
  "red",
  "orange",
  "green",
  "blue",
  "indigo",
  "purple",
  "pink",
  "graphite",
];

export const ACCENT_KEY = "taskies.accent";

/** Reads a stored value; anything unknown reads as `red`. */
export function parseAccent(value: string | null | undefined): Accent {
  return ACCENTS.find((accent) => accent === value) ?? "red";
}

export function readAccent(): Accent {
  try {
    return parseAccent(globalThis.localStorage?.getItem(ACCENT_KEY));
  } catch {
    return "red";
  }
}

/** Shows `accent` on this page. */
export function applyAccent(accent: Accent): void {
  const root = globalThis.document?.documentElement;
  if (root) root.dataset.accent = accent;
}

/** Stores and shows `accent`. */
export function saveAccent(accent: Accent): void {
  try {
    if (accent === "red") globalThis.localStorage?.removeItem(ACCENT_KEY);
    else globalThis.localStorage?.setItem(ACCENT_KEY, accent);
  } catch {
    // Storage is blocked: the colour still applies to this page.
  }
  applyAccent(accent);
}
