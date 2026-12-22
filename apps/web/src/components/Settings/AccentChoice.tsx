import { ACCENTS, type Accent, readAccent, saveAccent } from "@web/theme";
import { useState } from "react";

export const ACCENT_LABEL: Record<Accent, string> = {
  red: "Rose",
  orange: "Orange",
  green: "Green",
  blue: "Blue",
  indigo: "Indigo",
  purple: "Purple",
  pink: "Pink",
  graphite: "Graphite",
};

/** The accent colour as round swatches, each drawn in its own colour. Saves and shows it. */
export function AccentChoice() {
  const [accent, setAccent] = useState<Accent>(readAccent);
  return (
    <fieldset className="flex flex-wrap gap-2.5">
      <legend className="sr-only">Accent Colour</legend>
      {ACCENTS.map((option) => (
        <label
          key={option}
          data-accent={option}
          title={ACCENT_LABEL[option]}
          className="relative size-7 cursor-pointer rounded-full bg-accent has-checked:ring-2 has-checked:ring-accent has-checked:ring-offset-2 has-checked:ring-offset-canvas has-focus-visible:outline-2 has-focus-visible:outline-offset-4 pointer-coarse:size-9"
        >
          <input
            type="radio"
            name="accent"
            value={option}
            aria-label={ACCENT_LABEL[option]}
            checked={accent === option}
            onChange={() => {
              saveAccent(option);
              setAccent(option);
            }}
            className="absolute inset-0 m-0 cursor-pointer appearance-none rounded-full"
          />
        </label>
      ))}
    </fieldset>
  );
}
