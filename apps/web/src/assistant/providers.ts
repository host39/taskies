import { AnthropicProvider } from "@web/assistant/anthropic";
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

  constructor(private readonly fetcher: typeof fetch = (input, init) => fetch(input, init)) {}

  watch(sync: Sync): void {
    const update = () => {
      const { accounts, status } = sync.getState();
      const connections = accounts.flatMap(({ id, kind, url }) => {
        const token = kind === "taskies" && status[id]?.status !== "signedOut" && sync.secret(id);
        return token ? [{ id, url, token }] : [];
      });
      void this.refresh(connections);
    };
    sync.subscribe(update);
    update();
  }

  async refresh(connections: Connection[]): Promise<void> {
    if (
      connections.length === this.connections.length &&
      connections.every(({ id, url, token }, index) => {
        const last = this.connections[index];
        return last.id === id && last.url === url && last.token === token;
      })
    )
      return;

    this.connections = connections;
    this.discovery?.abort();
    const controller = new AbortController();
    this.discovery = controller;
    this.select(undefined, connections.length > 0);
    // The first signed-in Taskies account with an assistant configured supplies the provider.
    const offered = await Promise.all(
      connections.map(async (connection) => {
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
          if (!response.ok || response.status === 204) return;
          const parsed = metadata.safeParse(await response.json());
          if (parsed.success) return { connection, config: { id: connection.id, ...parsed.data } };
        } catch {
          // Offline, or not a Taskies server.
        }
      })
    );
    if (!controller.signal.aborted)
      this.select(
        offered.find((item) => item !== undefined),
        false
      );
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
    return config.kind === "anthropic"
      ? new AnthropicProvider("server-managed", config.model, server, relay)
      : new OpenAiProvider("", config.model, server, config.name, relay);
  }

  private select(active: Active | undefined, loading: boolean): void {
    if (this.active === active && this.loading === loading) return;
    this.active = active;
    this.loading = loading;
    for (const listener of this.listeners) listener();
  }
}
