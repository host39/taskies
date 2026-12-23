import { createHash } from "node:crypto";
import path from "node:path";
import { defineConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { pluginPwa } from "#pwa";

// Applies the stored theme and accent colour before the first paint, so a dark page never flashes
// white. It mirrors `src/theme.ts`.
const THEME_SCRIPT = `try{var t=localStorage.getItem("taskies.theme");if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t;var a=localStorage.getItem("taskies.accent");if(a)document.documentElement.dataset.accent=a}catch(e){}`;

/**
 * Everything the page runs, styles, shows, and frames comes from its own origin, so no font,
 * script, image, or tracker is fetched from anyone else. Requests (`connect-src`) may only go to
 * servers a person connects in the app: the Taskies API, their CalDAV server, their AI provider.
 */
const CSP = [
  "default-src 'self'",
  `script-src 'self' 'wasm-unsafe-eval' 'sha256-${createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' https: http:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export default defineConfig({
  plugins: [
    pluginReact(),
    pluginPwa({
      serverPaths: [
        "/api",
        "/health",
        "/.well-known",
        "/mcp",
        "/authorize",
        "/token",
        "/register",
        "/callback",
        "/unlock",
      ],
    }),
  ],
  html: {
    title: "Taskies",
    // `lang="en"`, so screen readers pick the voice and pronunciation of the page's language.
    template: "./src/index.html",
    // The brand icons (docs/brand/README.md), built by `node scripts/brand/build.mjs --png`.
    favicon: "./src/assets/icons/favicon.svg",
    appIcon: {
      icons: [
        { src: "./src/assets/icons/apple-touch-icon.png", size: 180, target: "apple-touch-icon" },
      ],
    },
    // `viewport-fit=cover` lets the page draw under the phone's system bars; the shell pads
    // itself with the safe area insets (`--safe-*` in main.css). `resizes-content` shrinks the
    // page above the on-screen keyboard, so a field at the bottom stays in sight.
    meta: {
      "theme-color-light": {
        name: "theme-color",
        content: "#ffffff",
        media: "(prefers-color-scheme: light)",
      },
      "theme-color-dark": {
        name: "theme-color",
        content: "#1e1e1e",
        media: "(prefers-color-scheme: dark)",
      },
      viewport:
        "width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
    },
    tags: [
      // The browser build pins what the page may load (see `docs/privacy.md`); the policy comes
      // before every script. The Tauri apps get their own, stricter policy from `tauri.conf.json`.
      ...(process.env.NODE_ENV === "production" && !process.env.TASKIES_NATIVE
        ? [
            {
              tag: "meta",
              head: true,
              append: false,
              attrs: { "http-equiv": "Content-Security-Policy", content: CSP },
            },
          ]
        : []),
      { tag: "link", attrs: { rel: "manifest", href: "/manifest.webmanifest" } },
      { tag: "script", head: true, append: false, children: THEME_SCRIPT },
    ],
  },
  server: {
    port: 4000,
  },
  resolve: {
    alias: {
      "@web": path.join(import.meta.dirname, "src"),
      "@contracts": path.join(import.meta.dirname, "../../packages/contracts/ts"),
    },
  },
});
