# Taskies Brand Kit

The brand for **Taskies**, a self-hosted todo list application for the web, Linux and Android: the logo, app icons, social images and colour tokens. How the app itself is laid out (spacing, components, motion, voice) is in [docs/design.md](../design.md).

The mark is a stack of three hexagon pieces seen from above, flat edge in front. The top piece is lifted and ticked, a task that is done, and the two under it are faded, the tasks still to do. The gaps and the tick are holes, so the mark works on any background and as a themed Android icon.

## What's Inside

- `logo/svg` and `logo/png` (square logos at 1024 px, the others at 2x):
  - `taskies-icon`: white mark on a rose squircle. The main logo, used for every app icon, store listings, favicons, lockups and the project README.
  - `taskies-icon-light`: rose mark on a white squircle, for places where the rose tile would clash, such as a rose background.
  - `taskies-icon-dark`: rose mark on near-black, for dark surfaces.
  - `taskies-lockup`: icon plus wordmark, for headers and stores. `-white` is for dark backgrounds; `-rose` is a white icon and wordmark for rose backgrounds.
  - `taskies-wordmark`: "Taskies" in Inter Bold, as outlines (no font needed). `-white` for dark backgrounds.
  - `taskies-mark`: the mark alone in rose, on light backgrounds. `-white` for rose backgrounds; `-ink` in one colour for print and monochrome places.
  - `taskies-favicon`: the rose tile edge to edge, for browser tabs.
  - `taskies-maskable`: full-bleed rose square with the mark inside the safe zone.
- `icons`: `favicon.ico` (16, 32, 48), `favicon.svg`, `icon-16` to `icon-1024` PNGs, `apple-touch-icon-180.png`, `android-chrome-192.png`, `android-chrome-512.png`, `maskable-512.png`, `monochrome-432.png` (themed icons).
- `social`: `github-avatar-500.png` and `banner-1280x640` (repo social preview).
- `colors`: `taskies-tokens.css` (CSS variables, light then dark) and `tokens.json`.

`node scripts/brand/build.mjs` writes every SVG and the colour tokens from one geometry; `--png` also renders the PNGs and ICOs with Playwright's Chromium. Never edit the generated files by hand.

## Quick Use

Website `<head>`:

```html
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon-180.png">
<link rel="manifest" href="/site.webmanifest">
```

Web manifest icons:

```json
"icons": [
  { "src": "/android-chrome-192.png", "sizes": "192x192", "type": "image/png" },
  { "src": "/android-chrome-512.png", "sizes": "512x512", "type": "image/png" },
  { "src": "/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
]
```

Repo social preview: Settings, General, Social preview, upload `social/banner-1280x640.png`.

## Icon Sizes

| Size | File | Notes |
| --- | --- | --- |
| 16, 32, 48 | `icon-16/32/48.png`, `favicon.ico` | The rose tile edge to edge |
| 64 to 1024 | `icon-64` … `icon-1024.png` | The rose squircle with transparent corners |
| 180 | `apple-touch-icon-180.png` | Square, iOS rounds the corners |
| 192, 512 | `android-chrome-*.png` | Rose squircle |
| 512 | `maskable-512.png` | Square; the mark stays inside the centre 80% circle |

### Icons in the Apps

The same script writes the icons the apps ship:

| Platform | Files | Shape |
| --- | --- | --- |
| Web | `apps/web/src/assets/icons/`: `favicon.svg`, `apple-touch-icon.png` (wired in `rsbuild.config.ts`); `apps/web/public/icons/`: `android-chrome-192.png`, `android-chrome-512.png`, `maskable-512.png` (listed in `public/manifest.webmanifest`) | Rose tile, edge to edge, for the favicon; rose square for home screens |
| Linux, Windows, macOS | `apps/dca/icon.svg`, `apps/dca/icons/` (`*.png`, `icon.ico`, `icon.icns`, Windows `Square*Logo.png`) | Rose squircle with a white mark, transparent corners |
| Android | `mipmap-*` in `apps/apk/icons/android` and `apps/apk/gen/android/.../res` | Adaptive icon: white mark (foreground, also the themed monochrome layer) on rose (`ic_launcher_background`), inside the 66 dp safe zone; round and square legacy icons for Android 7 |

## Colors

Tokens live in `apps/web/src/assets/styles/main.css` as CSS variables and Tailwind colours (`bg-canvas`, `text-muted`, `bg-accent`, ...). Use the tokens, never raw hex values in components.

### Brand

| Name | Light | Dark | Use |
| --- | --- | --- | --- |
| Taskies Rose (`--accent`) | `#DC3048` | `#F25C72` | Primary buttons, the FAB, selection |
| Rose, pressed (`--accent-hover`) | `#D01E3A` | `#F67A8C` | Hover and pressed states |
| Rose text (`--accent-text`) | `#C41D3A` | `#FF8FA0` | Rose text and links on the page background |
| On rose (`--accent-fg`) | `#FFFFFF` | `#1E1E1E` | Text and icons on a rose fill |

Taskies Rose is a cool pink-red that gives Taskies a colour of its own. The logo and icons always use `#E8344E`; the app's `--accent` is a shade deeper, `#DC3048`, so white labels on it reach 4.5:1. Rose is the default accent (its setting is still called "red"). People can switch it in Settings, General: orange, green, blue, indigo, purple, pink, or graphite (each has a light and dark value in `main.css`). Every accent drives the same tokens, so components never check which one is on.

### Neutrals

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--canvas` | `#FFFFFF` | `#1E1E1E` | Page background |
| `--sidebar` | `#FCFAF8` | `#262626` | Sidebar and drawer |
| `--card` | `#F6F4F1` | `#2A2A2A` | Grouped cards (settings, the drawer) |
| `--raised` | `#FFFFFF` | `#2A2A2A` | Dialogs, menus, sheets |
| `--hover` | `#F2EFED` | `#333333` | Hover rows, secondary buttons |
| `--active` | Accent, 9% on the canvas | Accent, 18% on the canvas | The selected row, tab or segment |
| `--line` | `#E6E6E6` | `#3A3A3A` | Borders and dividers |
| `--fg` | `#202020` | `#ECECEC` | Body text |
| `--muted` | `#666666` | `#B3B3B3` | Secondary text |
| `--faint` | `#6D6D6D` | `#9B9B9B` | Hints, placeholders, empty checkboxes |

The light neutrals are slightly warm and the dark ones plain greys, so the rose stays the one colour that stands out. Priority colours are tuned to Taskies too, not borrowed from another app.

### Meaning

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--p1` | `#D92D4A` | `#FF6B81` | Priority 1 |
| `--p2` | `#D56E00` | `#FFA94D` | Priority 2 |
| `--p3` | `#1C7ED6` | `#4DABF7` | Priority 3 |
| `--overdue` | `#CE2B46` | `#FF7A8E` | Overdue dates, destructive actions |
| `--today` | `#057F25` | `#4CC86A` | Today |
| `--warning` | `#A84F00` | `#FFAB66` | Needs attention soon: a server that has not answered, signed out |
| `--habits` | `#0F6B63` | `#5FD0C5` | Marks what comes from Habits |
| `--milestones` | `#9A3412` | `#FFAB8A` | Marks what comes from Milestones |
| `--focus` | `#2563EB` | `#7AA7FF` | Keyboard focus ring (always blue, whatever the accent) |

### Contrast

Every token meets WCAG 2.2 AA on every surface (canvas, sidebar, card, raised, hover) in both themes and with every accent: body text 7:1 or more, muted, faint, due-date and accent text 4.5:1 or more, labels on an accent fill 4.5:1 or more, and the focus ring and priority rings 3:1 or more. `apps/web/tests/contrast.test.ts` checks each pair, so a colour change that breaks one fails the tests. Toast actions ("Undo") use the toast's own colour, underlined, because no accent reaches 4.5:1 on both toast backgrounds.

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

## Usage Rules

- Clear space around the icon is at least a quarter of its width. Nothing else sits inside it.
- Smallest sizes: icon 16 px, lockup 96 px wide.
- The name is "Taskies", with a capital T, in the wordmark and in running text.
- Use the files as they are. Don't stretch, rotate, outline, add shadows or gradients, recolour outside the palette, or put the rose icon on a rose background (use `taskies-icon-light` or `taskies-lockup-rose`).
- Inside the app the mark takes the accent colour the user picked (`apps/web/src/components/Logo/Logo.tsx`). App icons, store listings, and the favicon are always rose.

## Trademark

The Taskies™ name and logo are trademarks of this project. The repository's license does not cover them or the image files in this folder, and nobody may use them for another project. See [TRADEMARKS.md](../../TRADEMARKS.md).
