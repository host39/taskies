// Builds the Taskies logo, app icons, and favicons from one geometry (docs/brand/README.md).
//
//   node scripts/brand/build.mjs          writes the SVG sources
//   node scripts/brand/build.mjs --png    also renders every PNG, ICO, and ICNS
//
// `--png` needs Playwright with its Chromium (`require("playwright")`); the SVGs need nothing.

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.join(import.meta.dirname, "../..");

export const COLORS = {
  red: "#dc4c3e",
  coral: "#ff8a7e",
  ink: "#202020",
  night: "#1e1e1e",
  white: "#ffffff",
};

/** "taskies" in Inter Bold (SIL Open Font License 1.1), as outlines in font units (2048/em). */
const WORDMARK =
  "M683 -1118H474V-1384H174V-1118H20V-889H174V-301C174 -96 296 16 520 16C580 16 647 9 714 -11L671 -236C649 -230 599 -223 576 -223C503 -223 474 -256 474 -327V-889H683ZM1159.28 22C1324.28 22 1432.28 -51 1486.28 -155H1496.28V0H1780.28V-753C1780.28 -1024 1546.28 -1132 1306.28 -1132C1056.28 -1132 876.28 -1021 819.28 -827L1094.28 -781C1118.28 -853 1189.28 -910 1305.28 -910C1417.28 -910 1480.28 -856 1480.28 -761V-756C1480.28 -683 1401.28 -675 1209.28 -656C989.28 -635 787.28 -563 787.28 -313C787.28 -92 946.28 22 1159.28 22ZM1244.28 -189C1145.28 -189 1075.28 -234 1075.28 -321C1075.28 -411 1149.28 -454 1260.28 -470C1326.28 -479 1445.28 -495 1482.28 -521V-400C1482.28 -282 1384.28 -189 1244.28 -189ZM2449.56 22C2742.56 22 2949.56 -125 2949.56 -345C2949.56 -504 2845.56 -603 2629.56 -647L2428.56 -687C2322.56 -709 2284.56 -748 2284.56 -804C2284.56 -871 2360.56 -917 2458.56 -917C2567.56 -917 2630.56 -863 2654.56 -787L2920.56 -834C2878.56 -1016 2719.56 -1132 2454.56 -1132C2171.56 -1132 1984.56 -1000 1984.56 -785C1984.56 -618 2090.56 -512 2306.56 -468L2499.56 -428C2597.56 -408 2643.56 -372 2643.56 -313C2643.56 -246 2572.56 -198 2458.56 -198C2335.56 -198 2263.56 -249 2234.56 -354L1955.56 -306C1994.56 -98 2179.56 22 2449.56 22ZM3121.84 0H3421.84V-359L3507.84 -456L3819.84 0H4172.84L3733.84 -633L4151.84 -1118H3804.84L3438.84 -688H3421.84V-1490H3121.84ZM4279.12 0H4579.12V-1118H4279.12ZM4429.12 -1264C4519.12 -1264 4594.12 -1332 4594.12 -1418C4594.12 -1503 4519.12 -1572 4429.12 -1572C4338.12 -1572 4264.12 -1503 4264.12 -1418C4264.12 -1332 4338.12 -1264 4429.12 -1264ZM5308.4 22C5568.4 22 5746.4 -99 5801.4 -285L5529.4 -336C5497.4 -250 5418.4 -204 5313.4 -204C5162.4 -204 5060.4 -298 5053.4 -481H5818.4V-565C5818.4 -947 5585.4 -1132 5293.4 -1132C4966.4 -1132 4756.4 -898 4756.4 -553C4756.4 -200 4966.4 22 5308.4 22ZM5055.4 -669C5067.4 -807 5153.4 -906 5296.4 -906C5435.4 -906 5514.4 -815 5529.4 -669ZM6436.679999999999 22C6729.679999999999 22 6936.679999999999 -125 6936.679999999999 -345C6936.679999999999 -504 6832.679999999999 -603 6616.679999999999 -647L6415.679999999999 -687C6309.679999999999 -709 6271.679999999999 -748 6271.679999999999 -804C6271.679999999999 -871 6347.679999999999 -917 6445.679999999999 -917C6554.679999999999 -917 6617.679999999999 -863 6641.679999999999 -787L6907.679999999999 -834C6865.679999999999 -1016 6706.679999999999 -1132 6441.679999999999 -1132C6158.679999999999 -1132 5971.679999999999 -1000 5971.679999999999 -785C5971.679999999999 -618 6077.679999999999 -512 6293.679999999999 -468L6486.679999999999 -428C6584.679999999999 -408 6630.679999999999 -372 6630.679999999999 -313C6630.679999999999 -246 6559.679999999999 -198 6445.679999999999 -198C6322.679999999999 -198 6250.679999999999 -249 6221.679999999999 -354L5942.679999999999 -306C5981.679999999999 -98 6166.679999999999 22 6436.679999999999 22Z";
const WORDMARK_WIDTH = 7560; // including the full stop
const STOP = { cx: 7323, cy: -153, r: 172 }; // Inter Bold's full stop, as a circle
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
 * The mark: a lowercase "t" with a full stop. The task, then done. `scale` 1 is about 500 units
 * wide; the mark is centred on (cx, cy). `dot` colours the full stop (the mark's colour by default).
 */
export function mark(color, scale = 1, cx = 512, cy = 512, dot = color) {
  // Drawn around the mark's centre; the stroke and the dot share the 104-unit weight.
  const at = (x, y) => `${round(cx + x * scale)} ${round(cy + y * scale)}`;
  const t = `M${at(-87, -237)} L${at(-87, 101)} C${at(-87, 191)} ${at(-37, 231)} ${at(43, 231)} M${at(-197, -87)} L${at(83, -87)}`;
  const stroke = `fill="none" stroke="${color}" stroke-width="${round(104 * scale)}" stroke-linecap="round" stroke-linejoin="round"`;
  return `<path d="${t}" ${stroke}/><circle cx="${round(cx + 191 * scale)}" cy="${round(cy + 225 * scale)}" r="${round(60 * scale)}" fill="${dot}"/>`;
}

/** The wordmark "taskies.", `height` tall from baseline to ascender, its left edge at x and baseline at y. */
export function wordmark(color, height, x, y, stop = COLORS.red) {
  const scale = height / -WORDMARK_TOP;
  return `<g transform="translate(${round(x)} ${round(y)}) scale(${scale.toFixed(5)})"><path d="${WORDMARK}" fill="${color}"/><circle cx="${STOP.cx}" cy="${STOP.cy}" r="${STOP.r}" fill="${stop}"/></g>`;
}

const svg = (width, height, body, title = "Taskies") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"><title>${title}</title>${body}</svg>\n`;

const tile = (background, foreground, inset = 40) =>
  `<path d="${squircle(1024, inset)}" fill="${background}"/>${mark(foreground, 0.98)}`;

/** Icon and wordmark side by side; `text` is the wordmark colour. */
function lockup(text, stop, background = COLORS.red, foreground = COLORS.white) {
  const icon = 240;
  const height = 128;
  const gap = 56;
  const width = icon + gap + (WORDMARK_WIDTH * height) / -WORDMARK_TOP;
  const body = `<g transform="scale(${icon / 1024})">${tile(background, foreground)}</g>${wordmark(text, height, icon + gap, icon / 2 + height / 2 - 4, stop)}`;
  return svg(Math.ceil(width), icon, body);
}

export function sources() {
  const markOnly = (color, dot = color) => svg(1024, 1024, mark(color, 1.3, 512, 512, dot));
  const words = (color, stop) => {
    const height = 200;
    const width = Math.ceil((WORDMARK_WIDTH * height) / -WORDMARK_TOP);
    return svg(width + 20, 240, wordmark(color, height, 10, 220, stop));
  };
  return {
    "docs/brand/logo/mark.svg": markOnly(COLORS.red),
    "docs/brand/logo/mark-white.svg": markOnly(COLORS.white),
    "docs/brand/logo/mark-ink.svg": markOnly(COLORS.ink, COLORS.red),
    "docs/brand/logo/icon.svg": svg(1024, 1024, tile(COLORS.red, COLORS.white)),
    "docs/brand/logo/icon-light.svg": svg(1024, 1024, tile(COLORS.white, COLORS.red)),
    "docs/brand/logo/icon-dark.svg": svg(1024, 1024, tile(COLORS.night, COLORS.coral)),
    "docs/brand/logo/wordmark.svg": words(COLORS.ink, COLORS.red),
    "docs/brand/logo/wordmark-white.svg": words(COLORS.white, COLORS.white),
    "docs/brand/logo/lockup.svg": lockup(COLORS.ink, COLORS.red),
    "docs/brand/logo/lockup-dark.svg": lockup(COLORS.white, COLORS.coral),
    "docs/brand/logo/lockup-white.svg": lockup(
      COLORS.white,
      COLORS.white,
      COLORS.white,
      COLORS.red
    ),
    "apps/native/icon.svg": svg(1024, 1024, tile(COLORS.red, COLORS.white)),
    "apps/web/src/assets/icons/favicon.svg": svg(1024, 1024, tile(COLORS.red, COLORS.white, 0)),
  };
}

// Raster targets: [file, size, svg body on a 1024 canvas].
function rasters() {
  const desktop = tile(COLORS.red, COLORS.white);
  // iOS masks its own corners and refuses transparency: a full-bleed square.
  const square = `<rect width="1024" height="1024" fill="${COLORS.red}"/>${mark(COLORS.white, 0.95)}`;
  // Android adaptive icon: 108 dp canvas, everything inside the 66 dp safe circle.
  const foreground = mark(COLORS.white, 0.85);
  const round = `<circle cx="512" cy="512" r="512" fill="${COLORS.red}"/>${mark(COLORS.white, 0.95)}`;
  const legacy = `<path d="${squircle(1024, 48)}" fill="${COLORS.red}"/>${mark(COLORS.white, 0.9)}`;
  const icons = "apps/native/src-tauri/icons";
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
  for (const [name, size] of ios) list.push([`${icons}/ios/AppIcon-${name}.png`, size, square]);
  const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
  for (const res of [`${icons}/android`, "apps/native/src-tauri/gen/android/app/src/main/res"]) {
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

async function render() {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const png = async (size, body) => {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block}</style><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="${size}" height="${size}">${body}</svg>`
    );
    return page.screenshot({
      omitBackground: true,
      clip: { x: 0, y: 0, width: size, height: size },
    });
  };
  const { list, desktop } = rasters();
  for (const [file, size, body] of list) write(file, await png(size, body));
  const sizes = [16, 24, 32, 48, 64, 256];
  const icoImages = [];
  for (const size of sizes) icoImages.push([size, await png(size, desktop)]);
  write("apps/native/src-tauri/icons/icon.ico", ico(icoImages));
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
  write("apps/native/src-tauri/icons/icon.icns", icns(icnsImages));
  await browser.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [file, content] of Object.entries(sources())) write(file, content);
  if (process.argv.includes("--png")) await render();
}
