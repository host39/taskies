import { ACCENTS, type Accent, readAccent, saveAccent } from "@web/theme";
import { useState } from "react";
import { LuCheck } from "react-icons/lu";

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
    <fieldset className="rounded-3xl bg-card p-3">
      <legend className="sr-only">Colour</legend>
      <div className="grid grid-cols-4 gap-1 sm:grid-cols-8">
        {ACCENTS.map((option) => (
          <label
            key={option}
            data-accent={option}
            className="flex cursor-pointer flex-col items-center gap-1.5 rounded-2xl px-1 py-2 text-sm text-muted transition-colors hover:bg-hover has-[:checked]:font-semibold has-[:checked]:text-fg has-[:focus-visible]:outline-2"
          >
            <input
              type="radio"
              name="accent"
              value={option}
              checked={accent === option}
              onChange={() => {
                saveAccent(option);
                setAccent(option);
              }}
              className="sr-only"
            />
            <span
              aria-hidden
              className="inline-flex size-10 items-center justify-center rounded-full bg-accent text-accent-fg"
            >
              {accent === option && <LuCheck size={20} strokeWidth={3} />}
            </span>
            {ACCENT_LABEL[option]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
