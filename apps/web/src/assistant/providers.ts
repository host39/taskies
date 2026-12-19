// The providers the person added, on this device only. Names, models and URLs are kept in local
// storage; API keys go to the device's secrets with the sync credentials (`ai:<provider id>`),
// so they are never synced and never in backups.

import { ANTHROPIC_MODEL, AnthropicProvider } from "@web/assistant/anthropic";
import { OPENAI_URL, OpenAiProvider } from "@web/assistant/openai";
import { type Provider, type ProviderConfig, ProviderError } from "@web/assistant/types";
import type { Store } from "@web/store/types";

const KEY = "taskies.assistant.providers";

/** What the provider form starts with for each kind. */
export const DEFAULTS: Record<
  ProviderConfig["kind"],
  { name: string; model: string; baseUrl?: string }
> = {
  anthropic: { name: "Claude", model: ANTHROPIC_MODEL },
  openai: { name: "OpenAI", model: "gpt-5", baseUrl: OPENAI_URL },
  compatible: { name: "Ollama", model: "llama3.3", baseUrl: "http://localhost:11434/v1" },
};

/** The saved providers and which one is the default. */
export type Saved = { providers: ProviderConfig[]; selected?: string };

function secretId(provider: string): string {
  return `ai:${provider}`;
}

export class Providers {
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: Pick<Store, "loadDevice" | "write">,
    private readonly storage: Pick<Storage, "getItem" | "setItem"> = localStorage
  ) {}

  list(): Saved {
    try {
      const saved = JSON.parse(this.storage.getItem(KEY) ?? "null") as Saved | null;
      return saved && Array.isArray(saved.providers) ? saved : { providers: [] };
    } catch {
      return { providers: [] };
    }
  }

  /** Whether a provider is set up: without one the app shows no AI helper. */
  ready(): boolean {
    return this.list().providers.length > 0;
  }

  /** Calls `listener` after each change to the providers. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The default provider, or the first one. */
  selected(): ProviderConfig | undefined {
    const { providers, selected } = this.list();
    return providers.find((item) => item.id === selected) ?? providers[0];
  }

  select(id: string): void {
    this.save({ ...this.list(), selected: id });
  }

  /** Adds or replaces a provider; a `key` of `undefined` keeps the stored one. */
  async put(config: ProviderConfig, key?: string): Promise<void> {
    check(config);
    if (key !== undefined) {
      await this.store.write(
        {},
        key
          ? { secrets: { put: [{ id: secretId(config.id), secret: key }] } }
          : { secrets: { delete: [secretId(config.id)] } }
      );
    }
    const saved = this.list();
    const providers = saved.providers.filter((item) => item.id !== config.id);
    providers.push(config);
    this.save({ providers, selected: saved.selected ?? config.id });
  }

  async remove(id: string): Promise<void> {
    await this.store.write({}, { secrets: { delete: [secretId(id)] } });
    const saved = this.list();
    this.save({
      providers: saved.providers.filter((item) => item.id !== id),
      selected: saved.selected === id ? undefined : saved.selected,
    });
  }

  async hasKey(id: string): Promise<boolean> {
    return (await this.key(id)) !== undefined;
  }

  /** A client for the provider, with its key. */
  async open(config: ProviderConfig): Promise<Provider> {
    const key = (await this.key(config.id)) ?? "";
    return connect(config, key);
  }

  private async key(id: string): Promise<string | undefined> {
    const device = await this.store.loadDevice();
    return device.secrets.find((item) => item.id === secretId(id))?.secret;
  }

  private save(saved: Saved): void {
    this.storage.setItem(KEY, JSON.stringify(saved));
    for (const listener of this.listeners) listener();
  }
}

/** Refuses a provider that cannot work: no model, or no URL for a self-hosted one. */
export function check(config: ProviderConfig): void {
  if (!config.model.trim()) throw new ProviderError("Enter a model.");
  if (config.kind === "compatible" && !config.baseUrl?.trim()) {
    throw new ProviderError("Enter the server's base URL, for example http://localhost:11434/v1.");
  }
  if (config.baseUrl?.trim()) {
    try {
      const url = new URL(config.baseUrl);
      if (!/^https?:$/.test(url.protocol)) throw new Error("protocol");
    } catch {
      throw new ProviderError("The base URL must start with http:// or https://.");
    }
  }
}

/** A client for a provider and key. */
export function connect(config: ProviderConfig, key: string): Provider {
  if (config.kind === "anthropic") {
    if (!key) throw new ProviderError("Enter your Anthropic API key.");
    return new AnthropicProvider(key, config.model, config.baseUrl);
  }
  if (config.kind === "openai" && !key) throw new ProviderError("Enter your OpenAI API key.");
  return new OpenAiProvider(
    key,
    config.model,
    config.baseUrl?.trim() || OPENAI_URL,
    config.name || DEFAULTS[config.kind].name
  );
}

/** Sends a one-line request, so the settings can say whether key, URL and model work. */
export async function testConnection(provider: Provider): Promise<void> {
  const reply = await provider.reply({
    system: "Reply with the single word: ok",
    turns: [{ role: "user", text: "ping" }],
    tools: [],
  });
  if (reply.stop !== "done" || !reply.text.trim()) {
    throw new ProviderError(
      "The server did not return a complete text reply. Check the URL and model."
    );
  }
}
