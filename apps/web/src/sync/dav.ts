// HTTP for the CalDAV adapter: Basic auth, URLs resolved against the
// account URL, and the errors every such server shares. The protocol pieces (bodies, hrefs,
// multistatus parsing) come from the adapter's WebAssembly module.

import { accountRequest } from "@web/sync/request";
import { type Fetch, SyncError } from "@web/sync/types";

/** The `Authorization` header for a user name and password. */
export function basic(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

export type DavOptions = {
  depth?: 0 | 1 | "infinity";
  body?: string | ArrayBuffer;
  type?: string;
  headers?: Record<string, string>;
};

/** What a client needs from its adapter: a name for messages and the module's href helpers. */
export type DavProtocol<Multistatus> = {
  /** "CalDAV". */
  name: string;
  /** The page that explains how to allow this site (CORS). */
  help: string;
  join: (base: string, href: string) => string;
  parse: (xml: string, address: string) => Multistatus;
  timeout?: number;
};

/** An HTTP failure with a status the adapter can inspect without reading server text. */
export class DavHttpError extends SyncError {
  constructor(
    protocol: string,
    method: string,
    readonly httpStatus: number
  ) {
    super(`The ${protocol} server answered ${httpStatus} to ${method}.`, "error");
  }
}

/** HTTP for one account. */
export class DavClient<Multistatus> {
  constructor(
    private readonly fetcher: Fetch,
    private readonly url: string,
    private readonly auth: string,
    private readonly protocol: DavProtocol<Multistatus>
  ) {}

  private resolve(href: string): string {
    const target = this.protocol.join(this.url, href);
    if (new URL(target).origin !== new URL(this.url).origin) {
      throw new SyncError("Use a calendar on the configured server.", "error");
    }
    return target;
  }

  async send(method: string, href: string, options: DavOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: this.auth, ...options.headers };
    if (options.depth !== undefined) headers.depth = String(options.depth);
    if (options.body !== undefined) {
      headers["content-type"] = options.type ?? "application/xml; charset=utf-8";
    }
    const target = this.resolve(href);
    let response: Response;
    try {
      response = await accountRequest(
        this.fetcher,
        target,
        {
          method,
          headers,
          body: options.body,
          cache: "no-store",
        },
        this.protocol.timeout
      );
    } catch {
      throw new SyncError(
        `The ${this.protocol.name} server cannot be reached from this browser. It may be offline, or it does not allow this site (CORS).`,
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "error",
        undefined,
        this.protocol.help
      );
    }
    if (response.status === 401) {
      throw new SyncError("The server refused the user name or app password.", "signedOut");
    }
    return response;
  }

  /** A request that must answer `207 Multi-Status`. */
  async multistatus(method: string, href: string, options: DavOptions): Promise<Multistatus> {
    const response = await this.send(method, href, options);
    const text = await response.text();
    if (response.status !== 207) {
      throw new DavHttpError(this.protocol.name, method, response.status);
    }
    return this.parse(href, text);
  }

  parse(href: string, text: string): Multistatus {
    try {
      return this.protocol.parse(text, this.resolve(href));
    } catch (error) {
      throw new SyncError(
        `The ${this.protocol.name} server sent an unreadable answer: ${error}`,
        "error"
      );
    }
  }
}
