// Loads the WebAssembly domain in Node for tests.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { loadDomain } from "@taskies/wasm";

export async function loadTestDomain(): Promise<void> {
  const path = createRequire(import.meta.url).resolve("@taskies/wasm/pkg/taskies_wasm_bg.wasm");
  await loadDomain({ module_or_path: await readFile(path) });
}
