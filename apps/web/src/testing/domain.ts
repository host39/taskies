// Loads the WebAssembly modules in Node for tests.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { loadDomain } from "@taskies/wasm";
import { loadBackup } from "@taskies/wasm/backup";
import { loadCaldav } from "@taskies/wasm/caldav";
import { loadCrypto } from "@taskies/wasm/crypto";
import { loadEtesync } from "@taskies/wasm/etesync";
import { loadTools } from "@taskies/wasm/tools";
import { loadWebdav } from "@taskies/wasm/webdav";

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

/** The WebDAV module, which the app loads on demand for WebDAV accounts. */
export async function loadTestWebdav(): Promise<void> {
  await loadWebdav({ module_or_path: await bytes("taskies_webdav_wasm_bg.wasm") });
}

/** The EteSync module, which the app loads on demand for EteSync accounts. */
export async function loadTestEtesync(): Promise<void> {
  await loadEtesync({ module_or_path: await bytes("taskies_etesync_wasm_bg.wasm") });
}

/** The encryption module, which the app loads on demand for accounts with E2EE. */
export async function loadTestCrypto(): Promise<void> {
  await loadCrypto({ module_or_path: await bytes("taskies_crypto_wasm_bg.wasm") });
}

/** The MCP tools module, which the desktop app and the AI helper load on demand. */
export async function loadTestTools(): Promise<void> {
  await loadTools({ module_or_path: await bytes("taskies_tools_wasm_bg.wasm") });
}
