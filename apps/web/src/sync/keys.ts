// Where a device keeps the encryption key of an account after unlock (`docs/e2ee.md`, "Where a
// Device Keeps the Key"). The Tauri apps use the system's secret store, through commands of
// `packages/native`. Browsers use RSAuth's wrapped, session-bound storage in `browser-keys.ts`.

import type { Account } from "@taskies/wasm";
import type { Invoke } from "@web/store/native";
import type { DataKey } from "@web/sync/types";

export function exportedKey({ kid, key }: DataKey): string {
  return `${kid}.${key}`;
}

export function cachedKey(stored: string): DataKey | undefined {
  const [kid, key, extra] = stored.split(".");
  if (kid && key && extra === undefined) return { kid, key };
}

/** The system's secret store. Every call rejects when there is none or it stays locked. */
export interface KeyStore {
  load(account: Account): Promise<string | undefined>;
  save(account: Account, key: string): Promise<void>;
  remove(account: Account): Promise<void>;
}

/** The entry of an account: its server and its id on this device. */
function entry(account: Account): string {
  return `${account.url}|${account.id}`;
}

export class NativeKeys implements KeyStore {
  constructor(private readonly invoke: Invoke) {}

  static async open(): Promise<NativeKeys> {
    const { invoke } = await import("@tauri-apps/api/core");
    return new NativeKeys(invoke as Invoke);
  }

  async load(account: Account): Promise<string | undefined> {
    return (await this.invoke<string | null>("key_load", { entry: entry(account) })) ?? undefined;
  }

  async save(account: Account, key: string): Promise<void> {
    await this.invoke("key_save", { entry: entry(account), key });
  }

  async remove(account: Account): Promise<void> {
    await this.invoke("key_remove", { entry: entry(account) });
  }
}
