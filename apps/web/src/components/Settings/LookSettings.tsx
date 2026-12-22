import { AccentChoice } from "@web/components/Settings/AccentChoice";
import { PrefField, PrefGroup } from "@web/components/Settings/Pref";
import { type Density, saveDensity, useDensity } from "@web/components/TaskRow/density";
import { readTheme, saveTheme, type Theme } from "@web/theme";
import { useState } from "react";

export const THEME_LABEL: Record<Theme, string> = {
  light: "Light",
  dark: "Dark",
  system: "System",
};

const DENSITY_LABEL: Record<Density, string> = { compact: "Compact", comfortable: "Comfortable" };

/** Settings, "General": the theme, the accent colour and how tight the lists are. */
export function LookSettings() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const density = useDensity();
  return (
    <PrefGroup title="Appearance">
      <PrefField title="Theme">
        <Segments
          name="theme"
          label="Theme"
          labels={THEME_LABEL}
          value={theme}
          onChange={(next) => {
            saveTheme(next);
            setTheme(next);
          }}
        />
      </PrefField>
      <PrefField title="Accent Colour">
        <AccentChoice />
      </PrefField>
      <PrefField title="Density">
        <Segments
          name="density"
          label="Density"
          labels={DENSITY_LABEL}
          value={density}
          onChange={saveDensity}
        />
      </PrefField>
    </PrefGroup>
  );
}

/** A few choices side by side, as one switch of radio buttons. */
function Segments<Value extends string>({
  name,
  label,
  labels,
  value,
  onChange,
}: {
  name: string;
  label: string;
  labels: Record<Value, string>;
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <fieldset className="segments">
      <legend className="sr-only">{label}</legend>
      {(Object.keys(labels) as Value[]).map((option) => (
        <label key={option} className="segment">
          <input
            type="radio"
            name={name}
            value={option}
            className="sr-only"
            checked={option === value}
            onChange={() => onChange(option)}
          />
          {labels[option]}
        </label>
      ))}
    </fieldset>
  );
}
