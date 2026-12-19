// A validated file is installed in the existing device-only store, never in sync or backups.
import { AnthropicProvider } from "@web/assistant/anthropic";
import { OPENAI_URL, OpenAiProvider } from "@web/assistant/openai";
import { type Provider, type ProviderConfig, ProviderError } from "@web/assistant/types";
import type { Store } from "@web/store/types";
import { z } from "zod";

const CONFIG = "ai:config:v1";
const LEGACY = "taskies.assistant.providers";
const DEFAULT_ENDPOINT = { anthropic: "https://api.anthropic.com", openai: OPENAI_URL };
export const CONFIG_FILE_LIMIT = 64 * 1024;

const providerSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  kind: z.enum(["anthropic", "openai", "compatible"]),
  name: z.string().trim().min(1).max(120),
  model: z.string().trim().min(1).max(160),
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  apiKey: z.string().trim().min(1).max(8192).optional(),
  useSavedKey: z.literal(true).optional(),
});

const fileSchema = z.strictObject({
  version: z.literal(1),
  providers: z.array(providerSchema).max(20),
  defaultProvider: z.string().optional(),
});

// Previous versions wrote this metadata separately from the keys. Strip any unknown fields.
const legacySchema = z.object({
  providers: z.array(z.object(providerSchema.omit({ apiKey: true, useSavedKey: true }).shape)),
});

type FileConfig = z.infer<typeof fileSchema>;
type FileProvider = FileConfig["providers"][number];

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError("Choose a valid JSON configuration file.");
  }
}

function invalidFile(error: z.ZodError): ProviderError {
  const path = error.issues[0]?.path ?? [];
  // Schema paths, never submitted values, are safe to quote. Unknown keys get a generic error.
  if (path[0] === "providers" && typeof path[1] === "number") {
    const field = path[2];
    const prefix = `Provider ${path[1] + 1}`;
    if (typeof field === "string" && Object.hasOwn(providerSchema.shape, field)) {
      return new ProviderError(`${prefix}: check the ${field} field.`);
    }
    return new ProviderError(`${prefix}: check the provider fields in the configuration file.`);
  }
  return new ProviderError("Use a configuration file with version 1 and a providers list.");
}

function parse(text: string): FileConfig {
  const result = fileSchema.safeParse(readJson(text));
  if (!result.success) throw invalidFile(result.error);
  const ids = new Set(result.data.providers.map((provider) => provider.id));
  if (ids.size !== result.data.providers.length) {
    throw new ProviderError("Give each provider a different id.");
  }
  const selected = result.data.defaultProvider;
  if (selected !== undefined && !ids.has(selected)) {
    throw new ProviderError("Set defaultProvider to the id of a provider in the file.");
  }
  if (selected === undefined && ids.size > 1) {
    throw new ProviderError("Set defaultProvider when the file lists more than one provider.");
  }
  return result.data;
}

function endpoint(config: ProviderConfig): URL {
  const custom = config.baseUrl;
  const value =
    custom ?? (config.kind === "compatible" ? undefined : DEFAULT_ENDPOINT[config.kind]);
  if (!value) throw new ProviderError("Set baseUrl for each compatible provider.");
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    return url;
  } catch {
    throw new ProviderError(
      "Use an HTTP or HTTPS baseUrl without credentials, a query, or a fragment."
    );
  }
}

function sameEndpoint(left: ProviderConfig, right: ProviderConfig): boolean {
  try {
    return (
      left.kind === right.kind &&
      endpoint(left).href.replace(/\/+$/, "") === endpoint(right).href.replace(/\/+$/, "")
    );
  } catch {
    return false;
  }
}

function validate(provider: FileProvider): FileProvider {
  const url = endpoint(provider);
  if (provider.kind !== "compatible" && !provider.apiKey) {
    throw new ProviderError("Supply an API key for each Anthropic or OpenAI provider.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (provider.apiKey && url.protocol !== "https:" && !loopback) {
    throw new ProviderError("Use HTTPS for a provider with an API key, except on loopback.");
  }
  // Store the resolved endpoint, so a future change to defaults cannot redirect an installed key.
  return { ...provider, baseUrl: url.href.replace(/\/+$/, "") };
}

export class Providers {
  private readonly listeners = new Set<() => void>();
  private config: FileConfig = { version: 1, providers: [] };
  private problem: string | undefined;

  constructor(
    private readonly store: Pick<Store, "loadDevice" | "write">,
    private readonly legacy: Pick<Storage, "getItem"> | undefined = globalThis.localStorage
  ) {}

  async load(): Promise<void> {
    try {
      const stored = (await this.store.loadDevice()).secrets.find((row) => row.id === CONFIG);
      if (!stored) return;
      const config = parse(stored.secret);
      this.config = { ...config, providers: config.providers.map(validate) };
    } catch {
      this.problem =
        "The saved configuration could not be loaded. Import a valid configuration file.";
    }
  }

  error(): string | undefined {
    return this.problem;
  }

  ready(): boolean {
    return this.config.providers.length > 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  selected(): ProviderConfig | undefined {
    const provider = this.active();
    if (!provider) return undefined;
    const { id, kind, name, model, baseUrl } = provider;
    return { id, kind, name, model, baseUrl };
  }

  open(): Provider {
    const provider = this.active();
    if (!provider) throw new ProviderError("Import a provider configuration file first.");
    const { apiKey = "", kind, model, baseUrl, name } = provider;
    if (kind === "anthropic") return new AnthropicProvider(apiKey, model, baseUrl);
    return new OpenAiProvider(apiKey, model, baseUrl ?? OPENAI_URL, name);
  }

  async importFile(contents: string): Promise<void> {
    const file = parse(contents);
    const providers = await Promise.all(
      file.providers.map(async (provider) => {
        const { useSavedKey, ...fields } = provider;
        if (!useSavedKey) return validate(fields);
        if (fields.apiKey)
          throw new ProviderError("Supply either apiKey or useSavedKey for a provider.");
        return validate({ ...fields, apiKey: await this.savedKey(fields) });
      })
    );
    const config = { ...file, providers };
    await this.store.write(
      {},
      { secrets: { put: [{ id: CONFIG, secret: JSON.stringify(config) }] } }
    );
    this.config = config;
    this.problem = undefined;
    for (const listener of this.listeners) listener();
  }

  private active(): FileProvider | undefined {
    const { providers, defaultProvider } = this.config;
    return defaultProvider === undefined
      ? providers[0]
      : providers.find((item) => item.id === defaultProvider);
  }

  private async savedKey(provider: ProviderConfig): Promise<string> {
    const current = this.config.providers.find((item) => item.id === provider.id);
    if (current?.apiKey && sameEndpoint(current, provider)) return current.apiKey;

    // A known name is only a lookup hint. Never send the stored key to a different endpoint.
    const keyError =
      "No unambiguous saved key matches that provider name and endpoint. Supply apiKey in the file.";
    let candidates: ProviderConfig[] = [];
    try {
      const result = legacySchema.safeParse(readJson(this.legacy?.getItem(LEGACY) ?? "null"));
      if (result.success) candidates = result.data.providers;
    } catch {
      throw new ProviderError(keyError);
    }
    const matches = candidates.filter(
      (item) => item.name === provider.name && sameEndpoint(item, provider)
    );
    const keys = (await this.store.loadDevice()).secrets;
    const match =
      matches.length === 1
        ? keys.find((row) => row.id === `ai:${matches[0].id}`)?.secret
        : undefined;
    if (match) return match;
    throw new ProviderError(keyError);
  }
}
