import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RsbuildPlugin } from "@rsbuild/core";
import routes from "../src/routes/path";

/** Files above this size are saved for offline use when the app first asks for them. */
const PRECACHE_LIMIT = 4 * 1024 * 1024;
const ONLINE_ONLY = new Set(["assistant-anthropic", "assistant-tools"]);

type Options = {
  /** Paths the server answers itself. The worker never touches a request below them. */
  serverPaths: string[];
  /** Files of `public/` that the page needs to start offline, such as a theme script. */
  publicFiles?: string[];
};

function digest(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Writes `service-worker.js` (`worker.js` with the list of this build's files), which makes the app
 * start without a connection. See `docs/pwa.md`.
 */
export function pluginPwa({ serverPaths, publicFiles = [] }: Options): RsbuildPlugin {
  return {
    name: "app-pwa",
    apply: "build",
    setup(api) {
      api.processAssets(
        { stage: "report", targets: ["web"] },
        ({ assets, compilation, sources }) => {
          const page = assets["index.html"]?.source().toString() ?? "";
          const entries = [...page.matchAll(/(?:src|href)="(\/static\/[^"]+\.(?:js|css))"/g)].map(
            (match) => match[1]
          );
          if (!entries.length)
            throw new Error("index.html names no script or style of this build.");

          const onlineFiles = new Set<string>();
          for (const group of ONLINE_ONLY) {
            for (const chunk of compilation.namedChunkGroups.get(group)?.chunks ?? []) {
              if (
                chunk.canBeInitial() ||
                !chunk._groupsIterable.every(
                  ({ name }) => name !== undefined && ONLINE_ONLY.has(name)
                )
              )
                continue;
              for (const file of [...chunk._files, ...chunk._auxiliaryFiles]) onlineFiles.add(file);
            }
          }
          const files = Object.entries(assets)
            .filter(([name]) => name.startsWith("static/") && !/\.(?:map|txt|gz|br)$/.test(name))
            .filter(([name, asset]) => !onlineFiles.has(name) && asset.size() <= PRECACHE_LIMIT)
            .map(([name]) => `/${name}`)
            .sort();
          const worker = readFileSync(path.join(import.meta.dirname, "worker.js"), "utf8");
          const taskRoutes = Object.values(routes).filter(
            (route) => route.startsWith("/") && route !== routes.home && !route.startsWith("/auth/")
          );
          const version = digest(
            JSON.stringify([
              digest(worker),
              digest(page),
              files,
              serverPaths,
              taskRoutes,
              routes.today,
              publicFiles.map((name) =>
                digest(readFileSync(path.join(api.context.rootPath, "public", name)))
              ),
            ])
          );
          const build = {
            version,
            entries,
            files,
            publicFiles,
            serverPaths,
            taskRoutes,
            taskPage: routes.today,
          };
          compilation.emitAsset(
            "service-worker.js",
            new sources.RawSource(worker.replace('"__BUILD__"', () => JSON.stringify(build)))
          );
        }
      );
    },
  };
}
