import path from "node:path";
import { defineConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";

export default defineConfig({
  plugins: [pluginReact()],
  html: {
    title: "Taskies",
    // `viewport-fit=cover` lets the page draw under the phone's system bars; the shell pads
    // itself with the safe area insets (`--safe-*` in main.css). `resizes-content` shrinks the
    // page above the on-screen keyboard, so a field at the bottom stays in sight.
    meta: {
      viewport:
        "width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
    },
    // Applies the stored theme and accent colour before the first paint, so a dark page never flashes white. It
    // mirrors `src/theme.ts`.
    tags: [
      {
        tag: "script",
        head: true,
        append: false,
        children: `try{var t=localStorage.getItem("taskies.theme");if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t;var a=localStorage.getItem("taskies.accent");if(a)document.documentElement.dataset.accent=a}catch(e){}`,
      },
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
