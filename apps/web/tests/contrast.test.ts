// WCAG 2.2 AA contrast of the colour tokens in `main.css`, in both themes and for every accent.

import { describe, expect, test } from "@rstest/core";
import css from "@web/assets/styles/main.css?raw";
import { ACCENTS } from "@web/theme";

type Tokens = Record<string, string>;

/** The `--name: #rrggbb` tokens of the first rule whose selector is exactly `selector`. */
function tokens(selector: string): Tokens {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`no rule ${selector}`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((match) => [match[1], match[2]])
  );
}

function channel(hex: string, at: number): number {
  const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
  return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

function ratio(one: string, two: string): number {
  const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

const SURFACES = ["canvas", "sidebar", "card", "raised", "hover"];

/** Foreground token, the least ratio, and the surfaces it sits on. */
const PAIRS: [string, number, string[]][] = [
  ["fg", 7, SURFACES],
  ["muted", 4.5, SURFACES],
  ["faint", 4.5, SURFACES],
  ["overdue", 4.5, SURFACES],
  ["today", 4.5, SURFACES],
  ["warning", 4.5, SURFACES],
  ["habits", 4.5, SURFACES],
  ["milestones", 4.5, SURFACES],
  ["focus", 3, SURFACES],
  ["p1", 3, SURFACES],
  ["p2", 3, SURFACES],
  ["p3", 3, SURFACES],
  ["accent-text", 4.5, SURFACES],
  ["accent", 3, SURFACES],
  ["accent-fg", 4.5, ["accent", "accent-hover"]],
  ["toast-fg", 4.5, ["toast"]],
];

/** Every pair that falls short, as "fg on canvas: 3.45". */
function failures(theme: Tokens): string[] {
  const failed: string[] = [];
  for (const [fg, least, surfaces] of PAIRS) {
    for (const surface of surfaces) {
      const value = ratio(theme[fg], theme[surface]);
      if (value < least) failed.push(`${fg} on ${surface}: ${value.toFixed(2)}`);
    }
  }
  return failed;
}

const THEMES = {
  light: () => tokens(":root"),
  dark: () => ({ ...tokens(":root"), ...tokens('[data-theme="dark"]') }),
};

const ACCENT_RULES = {
  light: (accent: string) => tokens(`[data-accent="${accent}"]`),
  dark: (accent: string) =>
    tokens(
      `[data-theme="dark"][data-accent="${accent}"],\n[data-theme="dark"] [data-accent="${accent}"]`
    ),
};

describe("colour contrast", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const accent of ACCENTS) {
      test(`meets WCAG AA in the ${theme} theme with the ${accent} accent`, () => {
        expect(failures({ ...THEMES[theme](), ...ACCENT_RULES[theme](accent) })).toEqual([]);
      });
    }
  }

  test("reads every token it checks", () => {
    const light = THEMES.light();
    for (const [fg, , surfaces] of PAIRS) {
      for (const name of [fg, ...surfaces]) expect(light[name]).toMatch(/^#/);
    }
  });
});
