// Loads the WebAssembly modules in Node for tests.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { loadDomain } from "@taskies/wasm";
import { loadBackup } from "@taskies/wasm/backup";
import { loadCaldav } from "@taskies/wasm/caldav";

async function bytes(file: string): Promise<Buffer> {
  return readFile(createRequire(import.meta.url).resolve(`@taskies/wasm/pkg/${file}`));
}

export async function loadTestDomain(): Promise<void> {
  await loadDomain({ module_or_path: await bytes("taskies_wasm_bg.wasm") });
}

/** The backup module, which the app loads on demand (`components/Backup/backup.ts`). */
export async function loadTestBackup(): Promise<void> {
  await loadBackup({ module_or_path: await bytes("taskies_backup_wasm_bg.wasm") });
}

/** The CalDAV module, which the app loads on demand for CalDAV accounts. */
export async function loadTestCaldav(): Promise<void> {
  await loadCaldav({ module_or_path: await bytes("taskies_caldav_wasm_bg.wasm") });
}
