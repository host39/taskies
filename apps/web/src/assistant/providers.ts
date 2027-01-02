import { OpenAiProvider } from "@web/assistant/openai";
import { type Provider, type ProviderConfig, ProviderError } from "@web/assistant/types";
import { baseUrl } from "@web/sync/auth";
import type { Sync } from "@web/sync/engine";
import { accountRequest } from "@web/sync/request";
import { z } from "zod";

const PATH = "/api/v1/assistant";
const metadata = z.object({
  kind: z.enum(["anthropic", "compatible"]),
  name: z.string().min(1),
  model: z.string().min(1),
});

type Connection = { id: string; url: string; token: string };
type Active = { connection: Connection; config: ProviderConfig };

export class Providers {
  private readonly listeners = new Set<() => void>();
  private active?: Active;
  private loading = false;
  private connections: Connection[] = [];
  private discovery?: AbortController;
  private retryDiscovery = false;

  constructor(private readonly fetcher: typeof fetch = (input, init) => fetch(input, init)) {}

  watch(sync: Sync): () => void {
    const update = (reconnected = false) => {
      const { accounts, status } = sync.getState();
      const connections = accounts.flatMap(({ id, kind, url }) => {
        const token = kind === "taskies" && status[id]?.status !== "signedOut" && sync.secret(id);
        return token ? [{ id, url, token }] : [];
      });
      void this.refresh(connections, reconnected);
    };
    const unsubscribe = sync.subscribe(update);
    const online = () => update(true);
    globalThis.addEventListener?.("online", online);
    update();
    return () => {
      unsubscribe();
      globalThis.removeEventListener?.("online", online);
    };
  }

  async refresh(connections: Connection[], reconnected = false): Promise<void> {
    const same =
      connections.length === this.connections.length &&
      connections.every(({ id, url, token }, index) => {
        const last = this.connections[index];
        return last.id === id && last.url === url && last.token === token;
      });
    if (same && !(this.discovery ? reconnected : this.retryDiscovery)) return;

    if (!same) this.connections = connections;
    this.discovery?.abort();
    const controller = new AbortController();
    this.discovery = controller;
    const previous = same ? this.active : undefined;
    this.select(previous, !previous && connections.length > 0);
    const offered = await Promise.all(
      this.connections.map(async (connection) => {
        try {
          const response = await accountRequest(
            this.fetcher,
            `${baseUrl(connection.url)}${PATH}`,
            {
              headers: { authorization: `Bearer ${connection.token}` },
              signal: controller.signal,
            },
            5000
          );
          if (response.status === 204) return undefined;
          if (!response.ok) return null;
          const parsed = metadata.safeParse(await response.json());
          if (parsed.success) return { connection, config: { id: connection.id, ...parsed.data } };
          return null;
        } catch {
          return null;
        }
      })
    );
    if (controller.signal.aborted) return;
    this.discovery = undefined;
    this.retryDiscovery = offered.includes(null);
    const found = offered.find((item) => item != null);
    const unchanged =
      previous &&
      (found
        ? found.connection === previous.connection &&
          found.config.kind === previous.config.kind &&
          found.config.name === previous.config.name &&
          found.config.model === previous.config.model
        : offered[this.connections.indexOf(previous.connection)] === null);
    this.select(unchanged ? previous : found, false);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  selected = (): ProviderConfig | undefined => this.active?.config;

  isLoading = (): boolean => this.loading;

  open(): Provider {
    const active = this.active;
    if (!active) throw new ProviderError("The Taskies server has no AI helper configured.");
    const { connection, config } = active;
    const server = baseUrl(connection.url);
    const relay: typeof fetch = (_input, init) =>
      accountRequest(
        this.fetcher,
        `${server}${PATH}`,
        {
          method: "POST",
          body: init?.body,
          signal: init?.signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${connection.token}`,
          },
        },
        120_000
      );
    if (config.kind === "compatible") {
      return new OpenAiProvider("", config.model, server, config.name, relay);
    }
    let provider: Promise<Provider> | undefined;
    return {
      async reply(request) {
        provider ??= import(
          /* webpackChunkName: "assistant-anthropic" */ "@web/assistant/anthropic"
        )
          .then(
            ({ AnthropicProvider }) =>
              new AnthropicProvider("server-managed", config.model, server, relay)
          )
          .catch(() => {
            provider = undefined;
            throw new ProviderError(
              "Could not load the AI Provider. Check the connection and try again."
            );
          });
        return (await provider).reply(request);
      },
    };
  }

  private select(active: Active | undefined, loading: boolean): void {
    if (this.active === active && this.loading === loading) return;
    this.active = active;
    this.loading = loading;
    for (const listener of this.listeners) listener();
  }
}
