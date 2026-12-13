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

/** "taskies" in Inter Bold (SIL Open Font License 1.1), as outlines in font units (2048/em). */
const WORDMARK =
  "M683 -1118H474V-1384H174V-1118H20V-889H174V-301C174 -96 296 16 520 16C580 16 647 9 714 -11L671 -236C649 -230 599 -223 576 -223C503 -223 474 -256 474 -327V-889H683ZM1159.28 22C1324.28 22 1432.28 -51 1486.28 -155H1496.28V0H1780.28V-753C1780.28 -1024 1546.28 -1132 1306.28 -1132C1056.28 -1132 876.28 -1021 819.28 -827L1094.28 -781C1118.28 -853 1189.28 -910 1305.28 -910C1417.28 -910 1480.28 -856 1480.28 -761V-756C1480.28 -683 1401.28 -675 1209.28 -656C989.28 -635 787.28 -563 787.28 -313C787.28 -92 946.28 22 1159.28 22ZM1244.28 -189C1145.28 -189 1075.28 -234 1075.28 -321C1075.28 -411 1149.28 -454 1260.28 -470C1326.28 -479 1445.28 -495 1482.28 -521V-400C1482.28 -282 1384.28 -189 1244.28 -189ZM2449.56 22C2742.56 22 2949.56 -125 2949.56 -345C2949.56 -504 2845.56 -603 2629.56 -647L2428.56 -687C2322.56 -709 2284.56 -748 2284.56 -804C2284.56 -871 2360.56 -917 2458.56 -917C2567.56 -917 2630.56 -863 2654.56 -787L2920.56 -834C2878.56 -1016 2719.56 -1132 2454.56 -1132C2171.56 -1132 1984.56 -1000 1984.56 -785C1984.56 -618 2090.56 -512 2306.56 -468L2499.56 -428C2597.56 -408 2643.56 -372 2643.56 -313C2643.56 -246 2572.56 -198 2458.56 -198C2335.56 -198 2263.56 -249 2234.56 -354L1955.56 -306C1994.56 -98 2179.56 22 2449.56 22ZM3121.84 0H3421.84V-359L3507.84 -456L3819.84 0H4172.84L3733.84 -633L4151.84 -1118H3804.84L3438.84 -688H3421.84V-1490H3121.84ZM4279.12 0H4579.12V-1118H4279.12ZM4429.12 -1264C4519.12 -1264 4594.12 -1332 4594.12 -1418C4594.12 -1503 4519.12 -1572 4429.12 -1572C4338.12 -1572 4264.12 -1503 4264.12 -1418C4264.12 -1332 4338.12 -1264 4429.12 -1264ZM5308.4 22C5568.4 22 5746.4 -99 5801.4 -285L5529.4 -336C5497.4 -250 5418.4 -204 5313.4 -204C5162.4 -204 5060.4 -298 5053.4 -481H5818.4V-565C5818.4 -947 5585.4 -1132 5293.4 -1132C4966.4 -1132 4756.4 -898 4756.4 -553C4756.4 -200 4966.4 22 5308.4 22ZM5055.4 -669C5067.4 -807 5153.4 -906 5296.4 -906C5435.4 -906 5514.4 -815 5529.4 -669ZM6436.679999999999 22C6729.679999999999 22 6936.679999999999 -125 6936.679999999999 -345C6936.679999999999 -504 6832.679999999999 -603 6616.679999999999 -647L6415.679999999999 -687C6309.679999999999 -709 6271.679999999999 -748 6271.679999999999 -804C6271.679999999999 -871 6347.679999999999 -917 6445.679999999999 -917C6554.679999999999 -917 6617.679999999999 -863 6641.679999999999 -787L6907.679999999999 -834C6865.679999999999 -1016 6706.679999999999 -1132 6441.679999999999 -1132C6158.679999999999 -1132 5971.679999999999 -1000 5971.679999999999 -785C5971.679999999999 -618 6077.679999999999 -512 6293.679999999999 -468L6486.679999999999 -428C6584.679999999999 -408 6630.679999999999 -372 6630.679999999999 -313C6630.679999999999 -246 6559.679999999999 -198 6445.679999999999 -198C6322.679999999999 -198 6250.679999999999 -249 6221.679999999999 -354L5942.679999999999 -306C5981.679999999999 -98 6166.679999999999 22 6436.679999999999 22Z";
const WORDMARK_WIDTH = 7020;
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
 * The mark: a short list whose first item is done. A rounded square bullet with a tick and a bold
 * line, then two lighter rows that fade out. One colour; `check` is the tick, usually the colour
 * behind the mark. `scale` 1 is 586 by 514 units, centred on (cx, cy).
 */
export function mark(color, scale = 1, cx = 512, cy = 512, check = COLORS.white) {
  const n = (value) => round(value * scale);
  const x = (value) => round(cx + value * scale);
  const y = (value) => round(cy + value * scale);
  const square = (left, top, size, radius, opacity) =>
    `<rect x="${x(left)}" y="${y(top)}" width="${n(size)}" height="${n(size)}" rx="${n(radius)}" fill="${color}" fill-opacity="${opacity}"/>`;
  const line = (left, middle, width, height, opacity) =>
    `<rect x="${x(left)}" y="${y(middle - height / 2)}" width="${n(width)}" height="${n(height)}" rx="${n(height / 2)}" fill="${color}" fill-opacity="${opacity}"/>`;
  const tick = `<path d="M${x(-239.3)} ${y(-161.1)} l${n(28.8)} ${n(28.8)} l${n(52.8)} ${n(-57.6)}" fill="none" stroke="${check}" stroke-width="${n(23)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  return [
    square(-293, -257, 188, 56, 1),
    tick,
    line(-67, -163, 360, 104, 1),
    square(-241, 5, 84, 26, 0.6),
    line(-99, 47, 392, 80, 0.6),
    square(-241, 175, 84, 26, 0.35),
    line(-99, 217, 330, 80, 0.35),
  ].join("");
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
const tile = (background = COLORS.white, color = COLORS.rose, inset = 40, scale = 1.1) =>
  `<path d="${squircle(1024, inset)}" fill="${background}"/>${edge(background, inset)}${mark(color, scale, 512, 512, background === COLORS.white || background === COLORS.night ? COLORS.white : background)}`;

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
const favicon = () => tile(COLORS.rose, COLORS.white, 0, 1.25);

/** A full-bleed rose square with the mark inside the centre 80% circle, for maskable icons. */
const maskable = () =>
  `<rect width="1024" height="1024" fill="${COLORS.rose}"/>${mark(COLORS.white, 1, 512, 512, COLORS.rose)}`;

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
  const markOnly = (color, check) => svg(1024, 1024, mark(color, 1.5, 512, 512, check));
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
    [`${LOGO}-mark.svg`]: markOnly(COLORS.rose, COLORS.white),
    [`${LOGO}-mark-white.svg`]: markOnly(COLORS.white, COLORS.rose),
    [`${LOGO}-mark-ink.svg`]: markOnly(COLORS.ink, COLORS.white),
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
    "apps/dap/icon.svg": icon,
    "apps/web/src/assets/icons/favicon.svg": tab,
  };
}

// Raster targets: [file, size, svg body on a 1024 canvas].
function rasters() {
  // Every app icon is the rose tile with a white mark; the tick takes the rose behind it.
  const { rose, white } = COLORS;
  const desktop = tile(rose, white);
  // iOS masks its own corners and refuses transparency: a full-bleed square.
  const square = `<rect width="1024" height="1024" fill="${rose}"/>${mark(white, 1.1, 512, 512, rose)}`;
  // Android adaptive icon: 108 dp canvas, everything inside the 66 dp safe circle, on rose
  // (`ic_launcher_background`).
  const foreground = mark(white, 0.8, 512, 512, rose);
  const round = `<circle cx="512" cy="512" r="510" fill="${rose}"/>${mark(white, 1, 512, 512, rose)}`;
  const legacy = tile(rose, white, 48, 1.05);
  const icons = "apps/dap/icons";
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
    ["apps/web/src/assets/icons/icon-192.png", 192, square],
    ["apps/web/src/assets/icons/icon-512.png", 512, square],
    ["apps/web/src/assets/icons/apple-touch-icon.png", 180, square],
  ];
  const ios = [
    ["20x20@1x", 20],
    ["20x20@2x", 40],
    ["20x20@2x-1", 40],
    ["20x20@3x", 60],
    ["29x29@1x", 29],
    ["29x29@2x", 58],
    ["29x29@2x-1", 58],
    ["29x29@3x", 87],
    ["40x40@1x", 40],
    ["40x40@2x", 80],
    ["40x40@2x-1", 80],
    ["40x40@3x", 120],
    ["60x60@2x", 120],
    ["60x60@3x", 180],
    ["76x76@1x", 76],
    ["76x76@2x", 152],
    ["83.5x83.5@2x", 167],
    ["512@2x", 1024],
  ];
  for (const [name, size] of ios)
    list.push([`apps/ios/icons/ios/AppIcon-${name}.png`, size, square]);
  list.push(["apps/apk/icons/icon.png", 512, desktop], ["apps/ios/icons/icon.png", 512, desktop]);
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
  write("apps/dap/icons/icon.ico", ico(icoImages));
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
  write("apps/dap/icons/icon.icns", icns(icnsImages));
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
  const square = `<rect width="1024" height="1024" fill="${rose}"/>${mark(white, 1.1, 512, 512, rose)}`;
  const icons = "docs/brand/icons";
  // Below 64 px the edge-to-edge favicon tile reads better than the inset one.
  for (const size of [16, 32, 48]) write(`${icons}/icon-${size}.png`, await png(size, favicon()));
  for (const size of [64, 128, 256, 512, 1024])
    write(`${icons}/icon-${size}.png`, await png(size, desktop));
  write(`${icons}/apple-touch-icon-180.png`, await png(180, square));
  write(`${icons}/android-chrome-192.png`, await png(192, desktop));
  write(`${icons}/android-chrome-512.png`, await png(512, desktop));
  write(`${icons}/maskable-512.png`, await png(512, maskable()));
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
