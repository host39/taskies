// Security keys and passkeys in the Android app (`docs/e2ee.md`, "Where Keys Work"): the web view
// has no WebAuthn, so the app's `credentials` plugin (`apps/apk/gen/android/.../CredentialPlugin.kt`)
// runs the same ceremonies through Android's Credential Manager. Options go in and credentials come
// back as WebAuthn JSON. A credential holds the PRF output, the vault slot's secret: nothing here
// sends or logs one.

import type { CreationOptionsJson, CredentialJson, RequestOptionsJson } from "@taskies/wasm/crypto";

/** What the plugin answers a ceremony with: the credential's JSON, as Credential Manager wrote it. */
type Answer = { credential: string };

/** What the plugin answers `support` with. */
type Support = { available: boolean };

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(`plugin:credentials|${command}`, args);
}

/**
 * A failed ceremony as the `DOMException` a browser would throw, so both paths share one message
 * (`Cancelled`: the person closed the sheet, or no key of this account answered).
 */
export function failure(error: unknown): Error {
  // Tauri rejects with the plugin's `{ message, code }`, or with a message alone.
  const code = typeof error === "object" && error !== null ? (error as { code?: string }).code : "";
  const name =
    code === "Cancelled" ? "NotAllowedError" : code === "InvalidState" ? "InvalidStateError" : "";
  const failed = new Error("The key could not be used.");
  failed.name = name || "UnknownError";
  return failed;
}

type Prf = { enabled?: boolean; results?: { first?: string } };

/** The parts of Credential Manager's credential JSON the vault reads: id, type, PRF, `credProps`. */
export function credential(text: string): CredentialJson {
  const json = JSON.parse(text) as {
    id: string;
    rawId: string;
    type: string;
    clientExtensionResults?: { prf?: Prf; credProps?: { rk?: boolean } };
  };
  const results = json.clientExtensionResults ?? {};
  const extensions: NonNullable<CredentialJson["clientExtensionResults"]> = {};
  if (results.prf) {
    const { enabled, results: output } = results.prf;
    extensions.prf = {
      ...(enabled === undefined ? {} : { enabled }),
      ...(output?.first ? { results: { first: output.first } } : {}),
    };
  }
  if (results.credProps) extensions.credProps = { rk: results.credProps.rk };
  return { id: json.id, rawId: json.rawId, type: json.type, clientExtensionResults: extensions };
}

/** Whether Credential Manager can make and use passkeys on this phone (Android 9 and later). */
export async function androidKeys(): Promise<boolean> {
  try {
    return (await call<Support>("support")).available;
  } catch {
    return false;
  }
}

/** Makes a new vault key with Credential Manager. */
export async function androidCreate(options: CreationOptionsJson): Promise<CredentialJson> {
  let answer: Answer;
  try {
    answer = await call<Answer>("create", { options: JSON.stringify(options) });
  } catch (error) {
    throw failure(error);
  }
  return credential(answer.credential);
}

/** Asks a vault key for its PRF output with Credential Manager. */
export async function androidGet(options: RequestOptionsJson): Promise<CredentialJson> {
  let answer: Answer;
  try {
    answer = await call<Answer>("get", { options: JSON.stringify(options) });
  } catch (error) {
    throw failure(error);
  }
  return credential(answer.credential);
}
