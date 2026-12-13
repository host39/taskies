# Taskies Brand Guide

How Taskies looks, in one place: the logo, colours, type, spacing, and the few components everything else is built from. The visual version of this page is [guide.html](./guide.html) (open it from a checkout; it loads nothing from the network).

The goal is simple and calm: one cool rose, plenty of white space, clear lists, and a list that is already getting done.

## Logo

The mark is a short list whose first item is done: a rose rounded-square bullet with a white tick and a bold line, then two lighter rows that fade out. It shows what Taskies is at a glance, the square bullets set it apart from the round checkboxes of most task apps, and it holds up from a store icon down to a favicon. Everything is in [taskies-brand-kit.zip](https://github.com/host39/.github/blob/main/docs/brand/taskies-brand-kit.zip) in host39/.github: SVGs, PNG exports at common sizes, app icons, colour tokens, and this guide.

| File | Use |
| --- | --- |
| [logo/icon-rose.svg](./logo/icon-rose.svg) | The app icon: white mark on a rose squircle. Used for every app icon, store listings, favicons, lockups, and the project README. |
| [logo/icon.svg](./logo/icon.svg) | Rose mark on a white squircle, for places where the rose tile would clash, such as a rose background. |
| [logo/icon-dark.svg](./logo/icon-dark.svg) | Rose mark on near-black, for dark surfaces. |
| [logo/mark.svg](./logo/mark.svg) | The mark alone in rose, on light backgrounds. |
| [logo/mark-white.svg](./logo/mark-white.svg) | The mark alone in white, on rose backgrounds. |
| [logo/mark-ink.svg](./logo/mark-ink.svg) | One-colour ink, for print and monochrome places. |
| [logo/wordmark.svg](./logo/wordmark.svg) / [wordmark-white.svg](./logo/wordmark-white.svg) | "taskies" in Inter Bold, as outlines (no font needed). |
| [logo/lockup.svg](./logo/lockup.svg) / [lockup-dark.svg](./logo/lockup-dark.svg) | Rose icon and wordmark side by side, for headers, the README, and stores. |
| [logo/lockup-rose.svg](./logo/lockup-rose.svg) | White icon and wordmark, for rose backgrounds. |

### Rules

- Clear space around the icon is at least a quarter of its width. Nothing else sits inside it.
- Smallest sizes: icon 16 px, lockup 96 px wide.
- The wordmark is lowercase ("taskies"). In running text the name is "Taskies".
- Use the files as they are. Don't stretch, rotate, outline, add shadows or gradients, recolour outside the palette, or put the rose icon on a rose background (use `icon.svg` or `lockup-rose.svg`).
- Inside the app the mark takes the accent colour the user picked (`apps/web/src/components/Logo/Logo.tsx`). App icons, store listings, and the favicon are always rose.

### App Icons

`node scripts/brand/build.mjs` writes every SVG above from one geometry; `--png` also renders the raster icons with Playwright's Chromium. Never edit the PNGs by hand.

| Platform | Files | Shape |
| --- | --- | --- |
| Web | `apps/web/src/assets/icons/`: `favicon.svg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` (wired in `rsbuild.config.ts`, with a web manifest) | Rose tile, edge to edge, for the favicon; rose square for home screens |
| Linux, Windows, macOS | `apps/dap/icon.svg`, `apps/dap/icons/` (`*.png`, `icon.ico`, `icon.icns`, Windows `Square*Logo.png`) | Rose squircle with a white mark, transparent corners |
| Android | `mipmap-*` in `apps/apk/icons/android` and `apps/apk/gen/android/.../res` | Adaptive icon: white mark (foreground and themed monochrome) on rose (`ic_launcher_background`), inside the 66 dp safe zone; round and square legacy icons for Android 7 |
| iOS | `apps/ios/icons/ios/` | Full-bleed rose square (iOS rounds the corners) |

## Colour

Tokens live in `apps/web/src/assets/styles/main.css` as CSS variables and Tailwind colours (`bg-canvas`, `text-muted`, `bg-accent`, ...). Use the tokens, never raw hex values in components.

### Brand

| Name | Light | Dark | Use |
| --- | --- | --- | --- |
| Taskies Rose (`--accent`) | `#E8344E` | `#F25C72` | Primary buttons, the FAB, selection, the logo |
| Rose, pressed (`--accent-hover`) | `#D01E3A` | `#F67A8C` | Hover and pressed states |
| Rose text (`--accent-text`) | `#C41D3A` | `#FF8FA0` | Rose text and links on the page background |
| On rose (`--accent-fg`) | `#FFFFFF` | `#1E1E1E` | Text and icons on a rose fill |

Taskies Rose is a cool pink-red that gives Taskies a colour of its own. The icons always use `#E8344E`. Rose is the default accent (its setting is still called "red"). People can switch it in Settings, Look and feel: orange, green, blue, indigo, purple, pink, or graphite (each has a light and dark value in `main.css`). Every accent drives the same tokens, so components never check which one is on.

### Neutrals

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--canvas` | `#FFFFFF` | `#1E1E1E` | Page background |
| `--sidebar` | `#FCFAF8` | `#262626` | Sidebar and drawer |
| `--card` | `#F6F4F1` | `#2A2A2A` | Grouped cards (settings, the drawer) |
| `--raised` | `#FFFFFF` | `#2A2A2A` | Dialogs, menus, sheets |
| `--hover` | `#F2EFED` | `#333333` | Hover rows, secondary buttons |
| `--line` | `#E6E6E6` | `#3A3A3A` | Borders and dividers |
| `--fg` | `#202020` | `#ECECEC` | Body text |
| `--muted` | `#666666` | `#B3B3B3` | Secondary text |
| `--faint` | `#8A8A8A` | `#8F8F8F` | Placeholders, empty checkboxes |

The light neutrals are slightly warm and the dark ones plain greys, so the rose stays the one colour that stands out. Priority colours are tuned to Taskies too, not borrowed from another app.

### Meaning

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--p1` | `#D92D4A` | `#FF6B81` | Priority 1 |
| `--p2` | `#E67700` | `#FFA94D` | Priority 2 |
| `--p3` | `#1C7ED6` | `#4DABF7` | Priority 3 |
| `--overdue` | `#D92D4A` | `#FF7A8E` | Overdue dates, destructive actions |
| `--today` | `#058527` | `#4CC86A` | Today |
| `--focus` | `#2563EB` | `#7AA7FF` | Keyboard focus ring (always blue, whatever the accent) |

### Contrast

Body text is 16:1 (light) and 14:1 (dark); muted text is 5.7:1 and 8:1. Faint text (3.5:1 in light) is only for placeholders and hints, never for content. White on Taskies Rose is 4.2:1: fine for icons and bold labels of 18 px and up, a little under 4.5:1 for small text. Primary buttons with 14 px labels should move to the pressed rose `#D01E3A` (5.4:1) as their resting fill when the button styles are next touched.

## Typography

Taskies ships no web fonts (see [privacy.md](../privacy.md)): the apps use the system's own UI font, with Inter first when it is installed.

```css
font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
```

That gives SF Pro on Apple devices, Segoe UI on Windows, Roboto on Android, and Inter or Cantarell on Linux. If a fixed look is ever wanted everywhere, Inter (SIL Open Font License) may be bundled as a self-hosted `woff2`; never load it from a font service.

| Role | Size | Weight | Tailwind |
| --- | --- | --- | --- |
| Page title (phone) | 28 px | 700, tight tracking | `text-[28px] font-bold tracking-tight` |
| Page title (desktop) | 20 to 24 px | 700 | `text-xl` / `text-2xl font-bold` |
| Section heading | 14 px | 700 | `.section-heading` |
| Body (phone) | 16 px | 400 | `text-base` |
| Body and controls (desktop) | 14 px | 400, labels 600 | `text-sm` |
| Small (dates, chips, field labels) | 12 px | 400 or 600 | `text-xs` |

Three weights only: 400, 600, 700. Respect the system font size; never set text in fixed pixels where `rem` works.

## Spacing and Shape

- Spacing follows the 4 px grid of Tailwind: 4, 8, 12, 16, 24, 32, 48. Rows use 8 to 12 px vertical padding, sections 24 px apart.
- Touch targets are at least 44 px on touch screens (the checkbox keeps a 44 px target around its 22 px box).

| Radius | Size | Use |
| --- | --- | --- |
| `rounded-sm` / `rounded` | 2 to 4 px | Keyboard keys, tiny badges |
| `rounded-md` | 6 px | Buttons, fields, icon buttons |
| `rounded-lg` | 8 px | Task rows, toasts, menus |
| `rounded-xl` | 12 px | Dialogs, cards |
| `rounded-3xl` | 24 px | Phone bottom sheets (top corners) |
| `rounded-full` | Pill | Chips, the FAB, avatars |

Elevation is quiet: borders first, then `shadow-lg` for toasts and menus and `shadow-xl` for dialogs. No coloured shadows.

## Icons and Motion

- Icons come from Lucide (`react-icons/lu`): 2 px strokes, rounded ends, which match the mark. 18 px in navigation and rows, 16 px inline, 20 to 24 px on phones.
- Colour icons only when it means something (Inbox blue, Today green, priority flags); otherwise use `--muted`.
- Motion is short and soft: 150 to 300 ms, `ease-out`. Things rise into view, checkboxes fill when ticked. Everything respects `prefers-reduced-motion`.

## Components

The shared classes in `main.css` are the component kit; reuse them before adding new styles.

| Component | Class | Notes |
| --- | --- | --- |
| Task checkbox | `.task-check` | Rounded square like the logo's bullet, 18 px with a 5 px radius (22 px and 7 px on touch); border tinted by priority, fills with the accent when ticked. The same shape on the Android widgets |
| Task row | `.task-row` | 8 px radius, hover tint on pointer devices only |
| Chip | `.task-chip` | Pill, 12 px text, for dates, labels, projects |
| Primary button | `.primary-button` | Accent fill, 600 weight |
| Secondary button | `.secondary-button` | `--hover` fill |
| Danger button | `.danger-button` | Overdue red text, no fill |
| Text field | `.text-field` | 1 px `--line` border, 6 px radius |
| Dialog | `.sheet` | 12 px radius; a bottom sheet with 24 px top corners on phones |
| Toast | `.toast` | Inverted colours, bottom of the screen, with Undo |

## Voice

Short, plain, friendly. Say what happened and what to do next ("Task completed. Undo"), not how the system feels about it. Sentence case for buttons and headings in the app, no exclamation marks, no jargon.
