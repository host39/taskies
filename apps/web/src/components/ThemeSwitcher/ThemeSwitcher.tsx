import { applyTheme, readTheme, saveTheme, THEMES, type Theme, watchSystem } from "@web/theme";
import { useEffect, useState } from "react";
import type { IconType } from "react-icons";
import { LuMonitor, LuMoon, LuSun } from "react-icons/lu";

const OPTIONS: Record<Theme, { label: string; Icon: IconType }> = {
  system: { label: "System theme", Icon: LuMonitor },
  light: { label: "Light theme", Icon: LuSun },
  dark: { label: "Dark theme", Icon: LuMoon },
};

/** Three toggle buttons: follow the system, light, or dark. */
export function ThemeSwitcher() {
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    applyTheme(theme);
    return watchSystem(theme);
  }, [theme]);

  return (
    <fieldset className="flex items-center rounded-lg bg-hover p-0.5">
      <legend className="sr-only">Theme</legend>
      {THEMES.map((option) => {
        const { label, Icon } = OPTIONS[option];
        const active = option === theme;
        return (
          <button
            key={option}
            type="button"
            aria-label={label}
            aria-pressed={active}
            title={label}
            onClick={() => {
              saveTheme(option);
              setTheme(option);
            }}
            className={`inline-flex size-7 items-center justify-center rounded-md transition-colors ${
              active ? "bg-canvas text-fg shadow-sm" : "text-muted hover:text-fg"
            }`}
          >
            <Icon aria-hidden size={15} />
          </button>
        );
      })}
    </fieldset>
  );
}
