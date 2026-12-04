// The colour palette for projects and labels. The domain stores only the name; the hex values
// read on both themes' backgrounds and stay the same in light and dark, as dots and icons.

export type Color = { name: string; label: string; hex: string };

export const COLORS: readonly Color[] = [
  { name: "red", label: "Red", hex: "#db4035" },
  { name: "orange", label: "Orange", hex: "#ff9933" },
  { name: "yellow", label: "Yellow", hex: "#e6b800" },
  { name: "olive", label: "Olive", hex: "#afb83b" },
  { name: "green", label: "Green", hex: "#4fb03b" },
  { name: "teal", label: "Teal", hex: "#158fad" },
  { name: "sky", label: "Sky blue", hex: "#14aaf5" },
  { name: "blue", label: "Blue", hex: "#4073ff" },
  { name: "violet", label: "Violet", hex: "#884dff" },
  { name: "grape", label: "Grape", hex: "#af38eb" },
  { name: "magenta", label: "Magenta", hex: "#eb5cc8" },
  { name: "grey", label: "Grey", hex: "#808080" },
];

/** The default colour, for an empty or unknown name. */
export const DEFAULT_COLOR = "#808080";

/** The hex value of a colour name. */
export function colorHex(name: string): string {
  return COLORS.find((color) => color.name === name)?.hex ?? DEFAULT_COLOR;
}

/** The colour's name for people ("Sky blue"), or "Default". */
export function colorLabel(name: string): string {
  return COLORS.find((color) => color.name === name)?.label ?? "Default";
}
