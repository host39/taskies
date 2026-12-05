import { AccentChoice } from "@web/components/Settings/AccentChoice";
import { ThemeChoice } from "@web/components/Settings/ThemeChoice";
import { useId } from "react";

/** Settings, "Look and feel": the theme and the accent colour. */
export function LookSettings() {
  const id = useId();
  return (
    <div className="pref-page">
      <section aria-labelledby={`${id}-theme`} className="pref-group">
        <h2 id={`${id}-theme`} className="pref-title">
          Theme
        </h2>
        <ThemeChoice />
        <p className="pref-note">System follows your device's light or dark mode.</p>
      </section>
      <section aria-labelledby={`${id}-colour`} className="pref-group">
        <h2 id={`${id}-colour`} className="pref-title">
          Colour
        </h2>
        <AccentChoice />
      </section>
    </div>
  );
}
