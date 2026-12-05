import { readTheme, saveTheme, THEMES, type Theme } from "@web/theme";
import { useState } from "react";
import type { IconType } from "react-icons";
import { LuMonitor, LuMoon, LuSun } from "react-icons/lu";

export const THEME_LABEL: Record<Theme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

const ICONS: Record<Theme, IconType> = { system: LuMonitor, light: LuSun, dark: LuMoon };

/** Three large options: follow the system, light, or dark. Saves and shows the choice. */
export function ThemeChoice() {
  const [theme, setTheme] = useState<Theme>(readTheme);

  const choose = (next: Theme) => {
    saveTheme(next);
    setTheme(next);
  };

  return (
    <fieldset className="grid grid-cols-3 gap-2">
      <legend className="mb-3 text-base font-semibold text-fg">Theme</legend>
      {THEMES.map((option) => {
        const Icon = ICONS[option];
        return (
          <label
            key={option}
            className="flex min-h-24 cursor-pointer flex-col items-center justify-center gap-2 rounded-3xl border-2 border-transparent bg-card px-2 py-4 text-base text-fg transition-colors hover:bg-hover has-checked:border-accent has-checked:bg-active has-focus-visible:ring-2 has-focus-visible:ring-accent"
          >
            <input
              type="radio"
              name="theme"
              value={option}
              className="sr-only"
              checked={option === theme}
              onChange={() => choose(option)}
            />
            <Icon aria-hidden size={24} className="text-accent-text" />
            {THEME_LABEL[option]}
          </label>
        );
      })}
    </fieldset>
  );
}
