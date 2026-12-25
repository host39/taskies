// Builds the Taskies logo, app icons, and favicons from one geometry (docs/brand/README.md).
//
//   node scripts/brand/build.mjs          writes the SVG sources and colour tokens
//   node scripts/brand/build.mjs --png    also renders every PNG, ICO, and ICNS
//   node scripts/brand/build.mjs --kit    also zips docs/brand into taskies-brand-kit.zip in the temp folder (needs `zip`) and prints its path; the published kit lives in host39/.github docs/brand, so copy it there and never commit it here
//
// `--png` needs Playwright (`require("playwright")`) with its Chromium, or another Chromium in
// `CHROME_PATH`; the SVGs need nothing.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.join(import.meta.dirname, "../..");

export const COLORS = {
  rose: "#e8344e",
  ink: "#202020",
  night: "#1e1e1e",
  white: "#ffffff",
};

/** "Taskies" in Inter Bold (SIL Open Font License 1.1), as outlines in font units (2048/em). */
const WORDMARK =
  "M75 -1237H531V0H837V-1237H1292V-1490H75ZM1657 22C1822 22 1930 -51 1984 -155H1994V0H2278V-753C2278 -1024 2044 -1132 1804 -1132C1554 -1132 1374 -1021 1317 -827L1592 -781C1616 -853 1687 -910 1803 -910C1915 -910 1978 -856 1978 -761V-756C1978 -683 1899 -675 1707 -656C1487 -635 1285 -563 1285 -313C1285 -92 1444 22 1657 22ZM1742 -189C1643 -189 1573 -234 1573 -321C1573 -411 1647 -454 1758 -470C1824 -479 1943 -495 1980 -521V-400C1980 -282 1882 -189 1742 -189ZM2978 22C3271 22 3478 -125 3478 -345C3478 -504 3374 -603 3158 -647L2957 -687C2851 -709 2813 -748 2813 -804C2813 -871 2889 -917 2987 -917C3096 -917 3159 -863 3183 -787L3449 -834C3407 -1016 3248 -1132 2983 -1132C2700 -1132 2513 -1000 2513 -785C2513 -618 2619 -512 2835 -468L3028 -428C3126 -408 3172 -372 3172 -313C3172 -246 3101 -198 2987 -198C2864 -198 2792 -249 2763 -354L2484 -306C2523 -98 2708 22 2978 22ZM3681 0H3981V-359L4067 -456L4379 0H4732L4293 -633L4711 -1118H4364L3998 -688H3981V-1490H3681ZM4869 0H5169V-1118H4869ZM5019 -1264C5109 -1264 5184 -1332 5184 -1418C5184 -1503 5109 -1572 5019 -1572C4928 -1572 4854 -1503 4854 -1418C4854 -1332 4928 -1264 5019 -1264ZM5929 22C6189 22 6367 -99 6422 -285L6150 -336C6118 -250 6039 -204 5934 -204C5783 -204 5681 -298 5674 -481H6439V-565C6439 -947 6206 -1132 5914 -1132C5587 -1132 5377 -898 5377 -553C5377 -200 5587 22 5929 22ZM5676 -669C5688 -807 5774 -906 5917 -906C6056 -906 6135 -815 6150 -669ZM7088 22C7381 22 7588 -125 7588 -345C7588 -504 7484 -603 7268 -647L7067 -687C6961 -709 6923 -748 6923 -804C6923 -871 6999 -917 7097 -917C7206 -917 7269 -863 7293 -787L7559 -834C7517 -1016 7358 -1132 7093 -1132C6810 -1132 6623 -1000 6623 -785C6623 -618 6729 -512 6945 -468L7138 -428C7236 -408 7282 -372 7282 -313C7282 -246 7211 -198 7097 -198C6974 -198 6902 -249 6873 -354L6594 -306C6633 -98 6818 22 7088 22Z";
const WORDMARK_WIDTH = 7663;
const WORDMARK_TOP = -1490; // ascender of the `k`; the baseline is 0

const round = (value) => Number(value.toFixed(1));

/** A superellipse (n = 5): softer than a rounded rectangle, the shape of every app tile. */
export function squircle(size, inset = 0, n = 5) {
  const centre = size / 2;
  const radius = centre - inset;
  const points = [];
  for (let step = 0; step < 256; step += 1) {
    const angle = (2 * Math.PI * step) / 256;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const x = centre + radius * Math.sign(cos) * Math.abs(cos) ** (2 / n);
    const y = centre + radius * Math.sign(sin) * Math.abs(sin) ** (2 / n);
    points.push(`${round(x)} ${round(y)}`);
  }
  return `M${points.join(" L")} Z`;
}

/**
 * The mark as outlines on a 1024 canvas, centred on (512, 512): three hexagon pieces seen from
 * above, the top one lifted and ticked, the two under it faded. Each entry is an opacity and a path.
 * The gaps and the tick are holes, so whatever is behind shows through (themed Android icons too).
 */
export const MARK = [
  [
    1.0,
    "M653.5 177.1L370.5 177.1L233.3 334.0L370.5 490.9L653.5 490.9L790.7 334.0ZM406.0 359.1L401.8 355.3L400.1 353.0L397.2 348.1L395.3 342.8L394.8 340.0L394.6 334.3L394.9 331.4L395.5 328.7L397.5 323.3L400.5 318.5L404.3 314.3L406.6 312.5L408.9 311.0L414.1 308.6L419.6 307.3L425.3 307.1L430.9 308.0L436.3 310.0L441.1 312.9L487.1 347.9L587.3 264.8L592.0 261.6L594.6 260.4L600.0 258.7L605.7 258.2L611.3 258.7L616.8 260.3L621.8 263.0L626.2 266.5L629.8 270.9L632.5 275.9L633.5 278.6L634.6 284.2L634.8 287.0L634.3 292.7L633.6 295.4L631.4 300.7L630.0 303.1L626.4 307.6L506.4 407.2L501.8 410.4L496.7 412.5L494.0 413.3L488.5 413.9L483.0 413.5L477.6 412.0L472.6 409.6Z",
  ],
  [0.88, "M668.0 528.3L794.0 384.2L794.0 360.6L668.0 504.7Z"],
  [
    0.76,
    "M648.0 544.9L648.0 510.9L376.0 510.9L376.0 544.9ZM665.3 561.7L661.8 564.1L658.0 564.9L366.0 564.9L363.6 564.6L360.4 563.2L358.5 561.5L283.0 475.2L233.3 532.0L370.5 688.9L653.5 688.9L790.7 532.0L741.0 475.2ZM665.3 759.7L661.8 762.1L658.0 762.9L366.0 762.9L363.6 762.6L360.4 761.2L358.5 759.5L241.9 626.2L233.3 636.0L370.5 792.9L653.5 792.9L790.7 636.0L782.1 626.2Z",
  ],
  [
    0.67,
    "M794.0 582.2L794.0 558.6L668.0 702.7L668.0 726.3ZM794.0 686.2L794.0 662.6L668.0 806.7L668.0 830.3Z",
  ],
  [0.66, "M230.0 384.2L356.0 528.3L356.0 504.7L230.0 360.6Z"],
  [
    0.58,
    "M648.0 742.9L648.0 708.9L376.0 708.9L376.0 742.9ZM648.0 846.9L648.0 812.9L376.0 812.9L376.0 846.9Z",
  ],
  [
    0.5,
    "M356.0 726.3L356.0 702.7L230.0 558.6L230.0 582.2ZM356.0 830.3L356.0 806.7L230.0 662.6L230.0 686.2Z",
  ],
];

/** The mark in one colour, `scale` 1 being 564 by 670 units, centred on (cx, cy). */
export function mark(color, scale = 1, cx = 512, cy = 512) {
  const paths = MARK.map(
    ([opacity, d]) =>
      `<path d="${d}" fill="${color}" fill-opacity="${opacity}" fill-rule="evenodd"/>`
  ).join("");
  return `<g transform="translate(${cx} ${cy}) scale(${scale}) translate(-512 -512)">${paths}</g>`;
}

/** The wordmark "taskies", `height` tall from baseline to ascender, its left edge at x and baseline at y. */
export function wordmark(color, height, x, y) {
  const scale = height / -WORDMARK_TOP;
  return `<path d="${WORDMARK}" fill="${color}" transform="translate(${round(x)} ${round(y)}) scale(${scale.toFixed(5)})"/>`;
}

const svg = (width, height, body, title = "Taskies") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"><title>${title}</title>${body}</svg>\n`;

// A white tile gets a hairline edge, so it still reads on white docks and pages.
const edge = (background, inset) =>
  background === COLORS.white
    ? `<path d="${squircle(1024, inset + 3)}" fill="none" stroke="#000" stroke-opacity="0.08" stroke-width="6"/>`
    : "";

/** An app tile: the mark on a squircle. Rose with a white mark is the app icon. */
const tile = (background = COLORS.white, color = COLORS.rose, inset = 40, scale = 1) =>
  `<path d="${squircle(1024, inset)}" fill="${background}"/>${edge(background, inset)}${mark(color, scale)}`;

/** Icon and wordmark side by side; `text` is the wordmark colour. */
function lockup(text, background = COLORS.rose, color = COLORS.white) {
  const icon = 240;
  const height = 128;
  const gap = 56;
  const width = icon + gap + (WORDMARK_WIDTH * height) / -WORDMARK_TOP;
  const body = `<g transform="scale(${icon / 1024})">${tile(background, color)}</g>${wordmark(text, height, icon + gap, icon / 2 + height / 2 - 4)}`;
  return svg(Math.ceil(width), icon, body);
}

/** The full-bleed rose tile of the favicon: browser tabs are small and often white. */
const favicon = () => tile(COLORS.rose, COLORS.white, 0, 1.12);

/** A full-bleed rose square with the mark inside the centre 80% circle, for maskable icons. */
const maskable = () =>
  `<rect width="1024" height="1024" fill="${COLORS.rose}"/>${mark(COLORS.white, 1.1)}`;

/** The repo social preview: the lockup centred on the sidebar tone, over a faint dot grid. */
function banner() {
  const dots = [];
  for (let x = 16; x < 1280; x += 24) {
    for (let y = 16; y < 640; y += 24)
      dots.push(`<circle cx="${x}" cy="${y}" r="1.4" fill="#e6e6e6"/>`);
  }
  const lockupSvg = lockup(COLORS.ink);
  const [, width, height] = lockupSvg.match(/viewBox="0 0 (\d+) (\d+)"/).map(Number);
  const scale = 760 / width;
  const inner = lockupSvg.replace(/^<svg[^>]*><title>[^<]*<\/title>/, "").replace(/<\/svg>\n$/, "");
  const body = `<rect width="1280" height="640" fill="#fcfaf8"/>${dots.join("")}<g transform="translate(${round((1280 - width * scale) / 2)} ${round((640 - height * scale) / 2)}) scale(${scale.toFixed(4)})">${inner}</g>`;
  return svg(1280, 640, body);
}

/** Where the brand kit keeps its logo SVGs (docs/brand/README.md). */
const LOGO = "docs/brand/logo/svg/taskies";

export function sources() {
  const markOnly = (color) => svg(1024, 1024, mark(color, 1.35));
  const words = (color) => {
    const height = 200;
    const width = Math.ceil((WORDMARK_WIDTH * height) / -WORDMARK_TOP);
    return svg(width + 20, 240, wordmark(color, height, 10, 220));
  };
  const icon = svg(1024, 1024, tile(COLORS.rose, COLORS.white));
  const tab = svg(1024, 1024, favicon());
  return {
    [`${LOGO}-icon.svg`]: icon,
    [`${LOGO}-icon-light.svg`]: svg(1024, 1024, tile()),
    [`${LOGO}-icon-dark.svg`]: svg(1024, 1024, tile(COLORS.night, COLORS.rose)),
    [`${LOGO}-mark.svg`]: markOnly(COLORS.rose),
    [`${LOGO}-mark-white.svg`]: markOnly(COLORS.white),
    [`${LOGO}-mark-ink.svg`]: markOnly(COLORS.ink),
    [`${LOGO}-wordmark.svg`]: words(COLORS.ink),
    [`${LOGO}-wordmark-white.svg`]: words(COLORS.white),
    [`${LOGO}-lockup.svg`]: lockup(COLORS.ink),
    [`${LOGO}-lockup-white.svg`]: lockup(COLORS.white),
    [`${LOGO}-lockup-rose.svg`]: lockup(COLORS.white, COLORS.white, COLORS.rose),
    [`${LOGO}-favicon.svg`]: tab,
    [`${LOGO}-maskable.svg`]: svg(1024, 1024, maskable()),
    "docs/brand/icons/favicon.svg": tab,
    "docs/brand/social/banner-1280x640.svg": banner(),
    "docs/brand/colors/taskies-tokens.css": TOKENS,
    "docs/brand/colors/tokens.json": `${JSON.stringify(TOKENS_JSON, null, 2)}\n`,
    "apps/dca/icon.svg": icon,
    "apps/web/src/assets/icons/favicon.svg": tab,
  };
}

// Raster targets: [file, size, svg body on a 1024 canvas].
function rasters() {
  // Every app icon is the rose tile with a white mark.
  const { rose, white } = COLORS;
  const desktop = tile(rose, white);
  // Home screens mask the corners and refuse transparency: a full-bleed square.
  const square = `<rect width="1024" height="1024" fill="${rose}"/>${mark(white)}`;
  // Android adaptive icon: 108 dp canvas, everything inside the 66 dp safe circle, on rose
  // (`ic_launcher_background`).
  const foreground = mark(white, 0.85);
  const round = `<circle cx="512" cy="512" r="510" fill="${rose}"/>${mark(white)}`;
  const legacy = tile(rose, white, 48, 0.98);
  const icons = "apps/dca/icons";
  const list = [
    [`${icons}/32x32.png`, 32, desktop],
    [`${icons}/64x64.png`, 64, desktop],
    [`${icons}/128x128.png`, 128, desktop],
    [`${icons}/128x128@2x.png`, 256, desktop],
    [`${icons}/icon.png`, 512, desktop],
    [`${icons}/StoreLogo.png`, 50, desktop],
    ...[30, 44, 71, 89, 107, 142, 150, 284, 310].map((size) => [
      `${icons}/Square${size}x${size}Logo.png`,
      size,
      desktop,
    ]),
    ["apps/web/public/icons/android-chrome-192.png", 192, square],
    ["apps/web/public/icons/android-chrome-512.png", 512, square],
    ["apps/web/src/assets/icons/apple-touch-icon.png", 180, square],
  ];
  list.push(["apps/apk/icons/icon.png", 512, desktop]);
  const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
  for (const res of ["apps/apk/icons/android", "apps/apk/gen/android/app/src/main/res"]) {
    for (const [density, factor] of Object.entries(densities)) {
      const dir = `${res}/mipmap-${density}`;
      list.push([`${dir}/ic_launcher.png`, 48 * factor, legacy]);
      list.push([`${dir}/ic_launcher_round.png`, 48 * factor, round]);
      list.push([`${dir}/ic_launcher_foreground.png`, 108 * factor, foreground]);
    }
  }
  return { list, desktop };
}

/** An ICO that holds PNGs (Windows Vista and later read these). */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(([size, png], index) => {
    const entry = 6 + 16 * index;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map(([, png]) => png)]);
}

/** An ICNS that holds PNGs, keyed by their OSType. */
function icns(images) {
  const chunks = images.map(([type, png]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, "ascii");
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function write(file, data) {
  const target = path.join(ROOT, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, data);
}

/** A Chromium page that turns SVG into PNG; `close` ends it. */
async function painter() {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const page = await browser.newPage();
  /** Renders `body` (on a 1024 canvas, or a whole `<svg>` document) at `width` by `height`. */
  const png = async (width, body, height = width) => {
    await page.setViewportSize({ width, height });
    const image = body.startsWith("<svg")
      ? body.replace("<svg ", `<svg style="width:${width}px;height:${height}px" `)
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="${width}" height="${height}">${body}</svg>`;
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block}</style>${image}`
    );
    return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width, height } });
  };
  return { png, close: () => browser.close() };
}

async function render() {
  const { png, close } = await painter();
  const { list, desktop } = rasters();
  for (const [file, size, body] of list) write(file, await png(size, body));
  const sizes = [16, 24, 32, 48, 64, 256];
  const icoImages = [];
  for (const size of sizes) icoImages.push([size, await png(size, desktop)]);
  write("apps/dca/icons/icon.ico", ico(icoImages));
  const types = [
    ["icp4", 16],
    ["icp5", 32],
    ["icp6", 64],
    ["ic07", 128],
    ["ic08", 256],
    ["ic09", 512],
    ["ic10", 1024],
  ];
  const icnsImages = [];
  for (const [type, size] of types) icnsImages.push([type, await png(size, desktop)]);
  write("apps/dca/icons/icon.icns", icns(icnsImages));
  await close();
}

/** The colour tokens of the brand, for the kit (the app's own live in `main.css`). */
const TOKENS = `/* Taskies colour tokens (docs/brand/README.md). Light first, then dark. */
:root {
  --taskies-rose: #e8344e;
  --taskies-rose-pressed: #d01e3a;
  --taskies-rose-text: #c41d3a;
  --taskies-ink: #202020;
  --taskies-muted: #666666;
  --taskies-canvas: #ffffff;
  --taskies-sidebar: #fcfaf8;
  --taskies-card: #f6f4f1;
  --taskies-line: #e6e6e6;
  --taskies-p1: #d92d4a;
  --taskies-p2: #e67700;
  --taskies-p3: #1c7ed6;
  --taskies-today: #058527;
}

@media (prefers-color-scheme: dark) {
  :root {
    --taskies-rose: #f25c72;
    --taskies-rose-pressed: #f67a8c;
    --taskies-rose-text: #ff8fa0;
    --taskies-ink: #ececec;
    --taskies-muted: #b3b3b3;
    --taskies-canvas: #1e1e1e;
    --taskies-sidebar: #262626;
    --taskies-card: #2a2a2a;
    --taskies-line: #3a3a3a;
    --taskies-p1: #ff6b81;
    --taskies-p2: #ffa94d;
    --taskies-p3: #4dabf7;
    --taskies-today: #4cc86a;
  }
}
`;

/** The same colours as design tokens, with what each is for. */
const TOKENS_JSON = {
  color: {
    rose: {
      value: "#E8344E",
      dark: "#F25C72",
      usage: "The logo, primary buttons, the FAB, selection",
    },
    "rose-pressed": { value: "#D01E3A", dark: "#F67A8C", usage: "Hover and pressed states" },
    "rose-text": {
      value: "#C41D3A",
      dark: "#FF8FA0",
      usage: "Rose text and links on the page background",
    },
    ink: { value: "#202020", dark: "#ECECEC", usage: "Body text, the wordmark" },
    muted: { value: "#666666", dark: "#B3B3B3", usage: "Secondary text" },
    canvas: { value: "#FFFFFF", dark: "#1E1E1E", usage: "Page background" },
    sidebar: { value: "#FCFAF8", dark: "#262626", usage: "Sidebar and drawer, the social banner" },
    card: { value: "#F6F4F1", dark: "#2A2A2A", usage: "Grouped cards" },
    line: { value: "#E6E6E6", dark: "#3A3A3A", usage: "Borders and dividers" },
    p1: { value: "#D92D4A", dark: "#FF6B81", usage: "Priority 1" },
    p2: { value: "#E67700", dark: "#FFA94D", usage: "Priority 2" },
    p3: { value: "#1C7ED6", dark: "#4DABF7", usage: "Priority 3" },
    today: { value: "#058527", dark: "#4CC86A", usage: "Today" },
    night: { value: "#1E1E1E", usage: "Dark tile of icon-dark" },
  },
  font: { body: "Inter", fallback: "system UI font" },
};

/** The kit's own rasters: logo PNGs, web icons, and social images in docs/brand. */
async function brand() {
  const { png, close } = await painter();
  const files = sources();
  for (const [file, source] of Object.entries(files)) {
    if (!file.startsWith(LOGO)) continue;
    const [, width, height] = source.match(/viewBox="0 0 (\d+) (\d+)"/).map(Number);
    // Square logos render at 1024; the wide ones at twice their size.
    const scale = width === height ? 1 : 2;
    const target = file.replace("/svg/", "/png/").replace(/\.svg$/, ".png");
    write(target, await png(width * scale, source, height * scale));
  }
  const { rose, white } = COLORS;
  const desktop = tile(rose, white);
  const square = `<rect width="1024" height="1024" fill="${rose}"/>${mark(white)}`;
  const icons = "docs/brand/icons";
  // Below 64 px the edge-to-edge favicon tile reads better than the inset one.
  for (const size of [16, 32, 48]) write(`${icons}/icon-${size}.png`, await png(size, favicon()));
  for (const size of [64, 128, 256, 512, 1024])
    write(`${icons}/icon-${size}.png`, await png(size, desktop));
  write(`${icons}/apple-touch-icon-180.png`, await png(180, square));
  write(`${icons}/android-chrome-192.png`, await png(192, desktop));
  write(`${icons}/android-chrome-512.png`, await png(512, desktop));
  write(`${icons}/maskable-512.png`, await png(512, maskable()));
  // The Android themed icon: the adaptive foreground alone, tinted by the system.
  write(`${icons}/monochrome-432.png`, await png(432, mark(white, 0.85)));
  const tabs = [];
  for (const size of [16, 32, 48]) tabs.push([size, await png(size, favicon())]);
  write(`${icons}/favicon.ico`, ico(tabs));
  write("docs/brand/social/github-avatar-500.png", await png(500, square));
  write(
    "docs/brand/social/banner-1280x640.png",
    await png(1280, files["docs/brand/social/banner-1280x640.svg"], 640)
  );
  await close();
}

/** Zips docs/brand into the published kit, in the system temp folder; it goes to host39/.github docs/brand. */
function kit() {
  const work = mkdtempSync(path.join(tmpdir(), "taskies-kit-"));
  cpSync(path.join(ROOT, "docs/brand"), path.join(work, "taskies-brand-kit"), { recursive: true });
  const zip = path.join(work, "taskies-brand-kit.zip");
  execFileSync("zip", ["-qrX", zip, "taskies-brand-kit"], { cwd: work });
  rmSync(path.join(work, "taskies-brand-kit"), { recursive: true, force: true });
  process.stdout.write(`${zip}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [file, content] of Object.entries(sources())) write(file, content);
  if (process.argv.includes("--png")) {
    await render();
    await brand();
  }
  if (process.argv.includes("--kit")) kit();
}
