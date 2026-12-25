// A fake browser with WebAuthn PRF for tests: `navigator.credentials`, `PublicKeyCredential`, and
// `location`, with keys whose PRF output is a deterministic function of their secret and the
// salt, as a real authenticator's is.

import { createHmac } from "node:crypto";

type Binary = ArrayBuffer | ArrayBufferView;

function text(bytes: Binary | string): string {
  if (typeof bytes === "string") return bytes;
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Buffer.from(view).toString("base64url");
}

function buffer(value: string): ArrayBuffer {
  const bytes = Buffer.from(value, "base64url");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** A security key or passkey. */
export class FakeKey {
  readonly id: string;
  constructor(
    readonly secret: string,
    /** Whether it has PRF (`hmac-secret`). */
    readonly prf = true
  ) {
    this.id = Buffer.from(`credential-${secret}`).toString("base64url");
  }

  output(salt: string): string {
    return createHmac("sha256", this.secret).update(salt).digest("base64url");
  }

  /** A `PublicKeyCredential` with `first` (base64url) as its PRF output, if any. */
  credential(results: { enabled?: boolean; first?: string } | undefined) {
    return {
      id: this.id,
      rawId: buffer(this.id),
      type: "public-key",
      // An assertion's signed parts, as a key answers `get`; the vault reads none of them.
      response: {
        clientDataJSON: buffer(Buffer.from('{"type":"webauthn.get"}').toString("base64url")),
        authenticatorData: buffer(Buffer.from(`data-${this.secret}`).toString("base64url")),
        signature: buffer(Buffer.from(`signature-${this.secret}`).toString("base64url")),
        userHandle: null,
      },
      getClientExtensionResults: () => ({
        ...(results
          ? {
              prf: {
                ...(results.enabled === undefined ? {} : { enabled: results.enabled }),
                ...(results.first ? { results: { first: buffer(results.first) } } : {}),
              },
            }
          : {}),
      }),
    };
  }
}

type Options = {
  challenge?: Binary | string;
  extensions?: {
    prf?: {
      eval?: { first: Binary | string };
      evalByCredential?: Record<string, { first: Binary | string }>;
    };
  };
};

/** What the fake browser saw and does. */
export type FakeBrowser = {
  /** The key the person touches next. */
  key: FakeKey;
  /** Options the page passed, as JSON or binary. */
  calls: { kind: "create" | "get"; options: Options; mediation?: string }[];
  /** Makes the next ceremony fail with this `DOMException` name. */
  fail?: string;
  /** Whether `PublicKeyCredential` has the `parse*FromJSON` helpers. */
  parse: boolean;
  /** A conditional `get` waits until the page aborts it, as when nobody picks from the autofill. */
  hold?: boolean;
  restore: () => void;
};

/** The challenge of the browser's first ceremony, base64url. */
export function signedChallenge({ calls }: FakeBrowser): string {
  return text(calls[0]?.options.challenge ?? "");
}

/** Rejects as a browser does once `signal` aborts the request. */
function aborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const stop = () => reject(new DOMException("aborted", "AbortError"));
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Installs the fake browser on `globalThis` at `hostname`. `capabilities` is what
 * `getClientCapabilities` answers (`undefined`: the browser lacks it), and `conditional` what
 * `isConditionalMediationAvailable` answers (`undefined`: the browser lacks it).
 */
export function fakeBrowser(
  key: FakeKey,
  {
    hostname = "tasks.example.com",
    capabilities,
    parse = true,
    conditional,
  }: {
    hostname?: string;
    capabilities?: Record<string, boolean>;
    parse?: boolean;
    conditional?: boolean;
  } = {}
): FakeBrowser {
  const browser: FakeBrowser = { key, calls: [], parse, restore: () => undefined };
  const credentials = {
    create: async ({ publicKey }: { publicKey: Options }) => {
      browser.calls.push({ kind: "create", options: publicKey });
      if (browser.fail) throw new DOMException("refused", browser.fail);
      const current = browser.key;
      // A new credential carries its attestation; the vault reads none of it.
      const attestationObject = buffer(
        Buffer.from(`attestation-${current.secret}`).toString("base64url")
      );
      const made = (credential: ReturnType<FakeKey["credential"]>) => ({
        ...credential,
        response: { ...credential.response, attestationObject, getTransports: () => ["usb"] },
      });
      if (!current.prf) return made(current.credential(undefined));
      const salt = publicKey.extensions?.prf?.eval?.first;
      return made(
        current.credential({
          enabled: true,
          first: salt === undefined ? undefined : current.output(text(salt)),
        })
      );
    },
    get: async ({
      publicKey,
      mediation,
      signal,
    }: {
      publicKey: Options;
      mediation?: string;
      signal?: AbortSignal;
    }) => {
      browser.calls.push({ kind: "get", options: publicKey, mediation });
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (browser.hold && mediation === "conditional") await aborted(signal);
      if (browser.fail) throw new DOMException("refused", browser.fail);
      const current = browser.key;
      const salt = publicKey.extensions?.prf?.evalByCredential?.[current.id]?.first;
      if (!current.prf) return current.credential(undefined);
      // A key the options do not name still answers here, as a key with the same id would.
      const first = current.output(text(salt ?? "unknown"));
      return current.credential({ first });
    },
  };
  const api = {
    ...(capabilities ? { getClientCapabilities: async () => capabilities } : {}),
    ...(conditional === undefined
      ? {}
      : { isConditionalMediationAvailable: async () => conditional }),
    ...(parse
      ? {
          parseCreationOptionsFromJSON: (options: unknown) => options,
          parseRequestOptionsFromJSON: (options: unknown) => options,
        }
      : {}),
  };
  const target = globalThis as Record<string, unknown>;
  const saved = {
    location: Object.getOwnPropertyDescriptor(globalThis, "location"),
    PublicKeyCredential: Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential"),
    credentials: Object.getOwnPropertyDescriptor(globalThis.navigator, "credentials"),
  };
  Object.defineProperty(globalThis, "location", {
    value: { hostname, href: `https://${hostname}/`, origin: `https://${hostname}` },
    configurable: true,
  });
  Object.defineProperty(globalThis, "PublicKeyCredential", { value: api, configurable: true });
  Object.defineProperty(globalThis.navigator, "credentials", {
    value: credentials,
    configurable: true,
  });
  browser.restore = () => {
    for (const [name, descriptor] of [
      ["location", saved.location],
      ["PublicKeyCredential", saved.PublicKeyCredential],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete target[name];
    }
    if (saved.credentials) {
      Object.defineProperty(globalThis.navigator, "credentials", saved.credentials);
    } else {
      delete (globalThis.navigator as unknown as Record<string, unknown>).credentials;
    }
  };
  return browser;
}

/** A Tauri app the tests run in. */
export type FakeApp = {
  /** Plugin commands the page called, with their arguments. */
  calls: { command: string; args: Record<string, unknown> }[];
  /** The key the person touches next in Credential Manager (Android). */
  key: FakeKey;
  /** Makes the next Credential Manager ceremony fail with this plugin error code. */
  fail?: string;
  /** Makes Credential Manager report no passkey support (Android below 9). */
  unavailable?: boolean;
  restore: () => void;
};

const AGENTS = {
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/142.0 Mobile",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Edg/142.0",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  macos: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
};

/**
 * Runs the page as a Tauri app on `platform`: `isTauri`, the web view's user agent, and Tauri's
 * IPC, where the Android `credentials` plugin answers with `key` as Credential Manager would
 * (WebAuthn JSON, PRF output base64url).
 */
export function fakeApp(platform: keyof typeof AGENTS, key = new FakeKey("blue")): FakeApp {
  const app: FakeApp = { calls: [], key, restore: () => undefined };
  const target = globalThis as Record<string, unknown>;
  const saved = {
    agent: Object.getOwnPropertyDescriptor(globalThis.navigator, "userAgent"),
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  };
  const answer = (current: FakeKey, prf: { enabled?: boolean; first?: string } | undefined) => ({
    credential: JSON.stringify({
      id: current.id,
      rawId: current.id,
      type: "public-key",
      response: { clientDataJSON: "e30" },
      clientExtensionResults: prf
        ? { prf: { enabled: prf.enabled, ...(prf.first ? { results: { first: prf.first } } : {}) } }
        : {},
    }),
  });
  const invoke = async (command: string, args: Record<string, unknown> = {}) => {
    app.calls.push({ command, args });
    if (command === "plugin:credentials|support") return { available: !app.unavailable };
    if (app.fail) throw { message: "refused", code: app.fail };
    const current = app.key;
    const options = JSON.parse(String(args.options)) as Options;
    if (command === "plugin:credentials|create") {
      if (!current.prf) return answer(current, undefined);
      const salt = options.extensions?.prf?.eval?.first;
      return answer(current, {
        enabled: true,
        first: salt === undefined ? undefined : current.output(text(salt)),
      });
    }
    if (command === "plugin:credentials|get") {
      if (!current.prf) return answer(current, undefined);
      const salt = options.extensions?.prf?.evalByCredential?.[current.id]?.first;
      return answer(current, { first: current.output(text(salt ?? "unknown")) });
    }
    throw { message: `unknown command ${command}` };
  };
  target.isTauri = true;
  Object.defineProperty(globalThis.navigator, "userAgent", {
    value: AGENTS[platform],
    configurable: true,
  });
  Object.defineProperty(globalThis, "window", {
    value: { __TAURI_INTERNALS__: { invoke } },
    configurable: true,
  });
  app.restore = () => {
    delete target.isTauri;
    if (saved.agent) Object.defineProperty(globalThis.navigator, "userAgent", saved.agent);
    else delete (globalThis.navigator as unknown as Record<string, unknown>).userAgent;
    if (saved.window) Object.defineProperty(globalThis, "window", saved.window);
    else delete target.window;
  };
  return app;
}
