// The device token of the last password sign-in, for each server and username: with it, a stranger
// who guesses passwords cannot lock this device out (rsauth ADR-002). It opens nothing, so it stays
// in localStorage when a person signs out or removes the account. Never log it.

import { z } from "zod";

/** The localStorage key of the device tokens. */
export const DEVICES_KEY = "taskies.sign-in-devices";

const devicesSchema = z.record(z.string(), z.string());

function entry(url: string, username: string): string {
  return `${new URL(url).origin} ${username.trim().toLowerCase()}`;
}

function read(): Record<string, string> {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(DEVICES_KEY) ?? "{}");
    return devicesSchema.safeParse(stored).data ?? {};
  } catch {
    // Blocked storage, or not JSON: this device is not known.
    return {};
  }
}

/** This device's token for `username` on the server at `url`. */
export function deviceToken(url: string, username: string): string | undefined {
  return read()[entry(url, username)];
}

export function keepDevice(url: string, username: string, token: string): void {
  const devices = { ...read(), [entry(url, username)]: token };
  try {
    globalThis.localStorage?.setItem(DEVICES_KEY, JSON.stringify(devices));
  } catch {
    // Blocked or full storage: the sign-in works without it.
  }
}
