// Security keys and passkeys as ways to unlock end-to-end encryption, through the browser's
// WebAuthn PRF extension (`docs/e2ee.md`, "Security Keys"). `@taskies/wasm/crypto` builds every
// option and reads every credential; this module only calls `navigator.credentials`. The PRF
// output in a credential is the vault slot's secret: it stays on this device, and nothing here
// sends or logs a credential. Keys are also a second sign-in factor (`signInKey`, registered with
// `registerKey`): the server builds those options and verifies the credential, which carries no
// PRF output.

import {
  type CreationOptionsJson,
  type CredentialJson,
  type CredentialObject,
  credentialJson,
  isRpId,
  loadCrypto,
  type RequestOptionsJson,
} from "@taskies/wasm/crypto";
import { isNative } from "@web/native";
import type { Assertion, CreationOptions, KeyOptions, Registration } from "@web/sync/auth";

/** `PublicKeyCredential` with the WebAuthn Level 3 helpers some browsers lack. */
type Credentials = {
  getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
  isConditionalMediationAvailable?: () => Promise<boolean>;
  parseCreationOptionsFromJSON?: (options: unknown) => PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?: (options: unknown) => PublicKeyCredentialRequestOptions;
};

function api(): Credentials | undefined {
  return (globalThis as { PublicKeyCredential?: Credentials }).PublicKeyCredential;
}

/**
 * The relying party id of keys made and used on this page: its hostname, which is the only one
 * a browser lets the page use. Vault keys are never verified by a server, so it need not match
 * the server's sign-in settings.
 */
export function rpId(): string {
  return globalThis.location?.hostname ?? "";
}

/** The answer of the last `keySupport` check, so screens opened later show it at once. */
let known = false;

/** What the last `keySupport` check found; `false` before one finished. */
export function knownSupport(): boolean {
  return known;
}

async function check(): Promise<boolean> {
  if (isNative()) return false;
  const credentials = api();
  if (!credentials || !globalThis.navigator?.credentials) return false;
  const capabilities = await credentials.getClientCapabilities?.().catch(() => undefined);
  if (capabilities?.["extension:prf"] === false) return false;
  await loadCrypto();
  return isRpId(rpId());
}

/**
 * Whether this device can add and use security keys for encryption: a browser (the Tauri web
 * views lack WebAuthn), with WebAuthn, PRF unless the browser says it has none, and a hostname
 * that can be a relying party id (not an IP address). A browser that cannot tell is tried, and a
 * key without PRF is refused then (`NoPrf`).
 */
export async function keySupport(): Promise<boolean> {
  known = await check();
  return known;
}

/**
 * Whether this device can answer a server's security key request at sign-in: a browser with
 * WebAuthn (the Tauri web views lack it). No PRF is needed, and the browser checks the server's
 * relying party id against the page.
 */
export function signInKeys(): boolean {
  return !isNative() && Boolean(api() && globalThis.navigator?.credentials);
}

function bytes(text: string): ArrayBuffer {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer;
}

/** Creation options for browsers without `parseCreationOptionsFromJSON`. */
function creation(options: CreationOptionsJson): PublicKeyCredentialCreationOptions {
  return {
    ...options,
    challenge: bytes(options.challenge),
    user: { ...options.user, id: bytes(options.user.id) },
    excludeCredentials: options.excludeCredentials.map((entry) => ({
      type: entry.type,
      id: bytes(entry.id),
    })),
    authenticatorSelection: options.authenticatorSelection as AuthenticatorSelectionCriteria,
    attestation: options.attestation as AttestationConveyancePreference,
    extensions: {
      credProps: true,
      prf: { eval: { first: bytes(options.extensions.prf.eval.first) } },
    } as AuthenticationExtensionsClientInputs,
  };
}

/** Request options for browsers without `parseRequestOptionsFromJSON`. */
function request(options: RequestOptionsJson): PublicKeyCredentialRequestOptions {
  const salts = Object.fromEntries(
    Object.entries(options.extensions.prf.evalByCredential).map(([id, salt]) => [
      id,
      { first: bytes(salt.first) },
    ])
  );
  return {
    ...options,
    challenge: bytes(options.challenge),
    allowCredentials: options.allowCredentials.map((entry) => ({
      type: entry.type,
      id: bytes(entry.id),
    })),
    userVerification: options.userVerification as UserVerificationRequirement,
    extensions: { prf: { evalByCredential: salts } } as AuthenticationExtensionsClientInputs,
  };
}

function text(buffer: ArrayBuffer | ArrayBufferView): string {
  const view =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Sign-in request options for browsers without `parseRequestOptionsFromJSON`. */
function signInRequest(options: KeyOptions): PublicKeyCredentialRequestOptions {
  return {
    challenge: bytes(options.challenge),
    timeout: options.timeout,
    rpId: options.rpId,
    allowCredentials: options.allowCredentials.map((entry) => ({
      type: entry.type,
      id: bytes(entry.id),
      transports: entry.transports as AuthenticatorTransport[] | undefined,
    })),
    userVerification: options.userVerification as UserVerificationRequirement,
  };
}

/** The parts of an assertion credential the server reads. */
type AssertionObject = {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment?: string | null;
  response: {
    clientDataJSON: ArrayBuffer;
    authenticatorData: ArrayBuffer;
    signature: ArrayBuffer;
    userHandle: ArrayBuffer | null;
  };
};

/** An assertion as `credential.toJSON()` writes it, without extension results. */
export function assertionJson(credential: AssertionObject): Assertion {
  const { response } = credential;
  return {
    id: credential.id,
    rawId: text(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: text(response.clientDataJSON),
      authenticatorData: text(response.authenticatorData),
      signature: text(response.signature),
      ...(response.userHandle ? { userHandle: text(response.userHandle) } : {}),
    },
    ...(credential.authenticatorAttachment
      ? { authenticatorAttachment: credential.authenticatorAttachment }
      : {}),
    clientExtensionResults: {},
  };
}

/** A failed ceremony as a message for the user; the browser's own wording is not shown. */
function refused(error: unknown): Error {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "AbortError") {
    const cancelled = new Error("Cancelled, or the key did not answer in time.");
    cancelled.name = "Cancelled";
    return cancelled;
  }
  if (name === "InvalidStateError") {
    return new Error("This key is already set up for this account.");
  }
  return new Error("The browser could not use the key. Try again or use another key.");
}

/** The credential the browser returned, as JSON; `null` means no key answered. */
function read(credential: Credential | null): CredentialJson {
  if (!credential) throw refused(new DOMException("No credential", "NotAllowedError"));
  return credentialJson(credential as unknown as CredentialObject);
}

/** Makes a new vault key (`navigator.credentials.create`). */
export async function createKey(options: CreationOptionsJson): Promise<CredentialJson> {
  const publicKey = api()?.parseCreationOptionsFromJSON?.(options) ?? creation(options);
  try {
    return read(await navigator.credentials.create({ publicKey }));
  } catch (error) {
    throw error instanceof Error && error.name === "Cancelled" ? error : refused(error);
  }
}

/** Asks a vault key for its PRF output (`navigator.credentials.get`). */
export async function getKey(options: RequestOptionsJson): Promise<CredentialJson> {
  const publicKey = api()?.parseRequestOptionsFromJSON?.(options) ?? request(options);
  try {
    return read(await navigator.credentials.get({ publicKey }));
  } catch (error) {
    throw error instanceof Error && error.name === "Cancelled" ? error : refused(error);
  }
}

/** How a sign-in asks: `conditional` waits for a passkey picked in the username field's autofill. */
export type KeyRequest = { mediation?: "conditional"; signal?: AbortSignal };

/**
 * Asks a security key or passkey to answer the server's options (`navigator.credentials.get`):
 * the second sign-in step, a step-up, or a passkey sign-in. The assertion carries no extension
 * results, so no PRF output leaves the device. An aborted request fails as `Cancelled`.
 */
export async function signInKey(options: KeyOptions, request: KeyRequest = {}): Promise<Assertion> {
  const publicKey = api()?.parseRequestOptionsFromJSON?.(options) ?? signInRequest(options);
  try {
    const credential = await navigator.credentials.get({ publicKey, ...request });
    if (!credential) throw refused(new DOMException("No credential", "NotAllowedError"));
    return assertionJson(credential as unknown as AssertionObject);
  } catch (error) {
    throw error instanceof Error && error.name === "Cancelled" ? error : refused(error);
  }
}

/**
 * Whether the browser offers passkeys in the username field's autofill (conditional mediation):
 * a browser with WebAuthn that says so.
 */
export async function autofillSupported(): Promise<boolean> {
  if (!signInKeys()) return false;
  return (
    (await api()
      ?.isConditionalMediationAvailable?.()
      .catch(() => false)) ?? false
  );
}

/** Creation options of a sign-in key for browsers without `parseCreationOptionsFromJSON`. */
function signInCreation(options: CreationOptions): PublicKeyCredentialCreationOptions {
  return {
    rp: options.rp,
    user: { ...options.user, id: bytes(options.user.id) },
    challenge: bytes(options.challenge),
    pubKeyCredParams: options.pubKeyCredParams,
    timeout: options.timeout,
    excludeCredentials: options.excludeCredentials.map((entry) => ({
      type: entry.type,
      id: bytes(entry.id),
      transports: entry.transports as AuthenticatorTransport[] | undefined,
    })),
    authenticatorSelection: options.authenticatorSelection as AuthenticatorSelectionCriteria,
    attestation: options.attestation as AttestationConveyancePreference,
    extensions: options.extensions as AuthenticationExtensionsClientInputs,
  };
}

/** The parts of a new credential the server reads. */
type RegistrationObject = {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment?: string | null;
  response: {
    clientDataJSON: ArrayBuffer;
    attestationObject: ArrayBuffer;
    getTransports?: () => string[];
  };
  getClientExtensionResults?: () => { credProps?: { rk?: boolean } };
};

/** A new credential as `credential.toJSON()` writes it, with `credProps` only (never PRF). */
export function registrationJson(credential: RegistrationObject): Registration {
  const { response } = credential;
  const transports = response.getTransports?.();
  const credProps = credential.getClientExtensionResults?.().credProps;
  return {
    id: credential.id,
    rawId: text(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: text(response.clientDataJSON),
      attestationObject: text(response.attestationObject),
      ...(transports ? { transports } : {}),
    },
    ...(credential.authenticatorAttachment
      ? { authenticatorAttachment: credential.authenticatorAttachment }
      : {}),
    clientExtensionResults: credProps ? { credProps } : {},
  };
}

/** Makes a new security key or passkey for sign-in (`navigator.credentials.create`). */
export async function registerKey(options: CreationOptions): Promise<Registration> {
  const publicKey = api()?.parseCreationOptionsFromJSON?.(options) ?? signInCreation(options);
  try {
    const credential = await navigator.credentials.create({ publicKey });
    if (!credential) throw refused(new DOMException("No credential", "NotAllowedError"));
    return registrationJson(credential as unknown as RegistrationObject);
  } catch (error) {
    throw error instanceof Error && error.name === "Cancelled" ? error : refused(error);
  }
}
