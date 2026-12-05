import { AccentChoice } from "@web/components/Settings/AccentChoice";
import { ThemeChoice } from "@web/components/Settings/ThemeChoice";

/** Settings, "Look and feel": the theme and the accent colour. */
export function LookSettings() {
  return (
    <section aria-label="Look and feel" className="mb-10">
      <ThemeChoice />
      <p className="mt-3 text-sm text-muted">System follows your device's light or dark mode.</p>
      <AccentChoice />
    </section>
  );
}
