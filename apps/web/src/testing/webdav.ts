// An in-memory WebDAV server for tests: folders, files with ETags, `MKCOL`, `PROPFIND`
// (`Depth: 1`), `GET`, `PUT` and `DELETE` with `If-Match` and `If-None-Match: *`, and Basic auth.
// Enough of RFC 4918 to drive the WebDAV adapter the way a real server would.

type Entry = { body: Uint8Array; etag: string };

export type MemoryDav = {
  fetcher: (url: string, init?: RequestInit) => Promise<Response>;
  /** Files by decoded path. */
  files: Map<string, Entry>;
  folders: Set<string>;
  /** Requests as `METHOD path`. */
  log: string[];
};

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A server that takes `username`:`password`. */
export function memoryDav(username = "sam", password = "secret"): MemoryDav {
  const files = new Map<string, Entry>();
  const folders = new Set<string>(["/"]);
  const log: string[] = [];
  let version = 0;
  const auth = `Basic ${btoa(`${username}:${password}`)}`;
  const parent = (path: string) => path.replace(/[^/]+\/?$/, "");

  const fetcher = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const encoded = new URL(url).pathname;
    const path = decodeURIComponent(encoded);
    log.push(`${method} ${path}`);
    if (headers.get("authorization") !== auth) return new Response(null, { status: 401 });
    const file = files.get(path);
    const ifMatch = headers.get("if-match");
    const ifNoneMatch = headers.get("if-none-match");
    switch (method) {
      case "MKCOL": {
        const folder = path.endsWith("/") ? path : `${path}/`;
        if (folders.has(folder) || files.has(path)) return new Response(null, { status: 405 });
        if (!folders.has(parent(folder))) return new Response(null, { status: 409 });
        folders.add(folder);
        return new Response(null, { status: 201 });
      }
      case "PROPFIND": {
        const folder = path.endsWith("/") ? path : `${path}/`;
        if (!folders.has(folder)) return new Response(null, { status: 404 });
        const responses = [
          `<d:response><d:href>${xml(encoded)}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ];
        for (const [name, entry] of files) {
          if (parent(name) !== folder) continue;
          const href = name.split("/").map(encodeURIComponent).join("/");
          responses.push(
            `<d:response><d:href>${xml(href)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>${xml(entry.etag)}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          );
        }
        return new Response(
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`,
          { status: 207 }
        );
      }
      case "GET":
        if (!file) return new Response(null, { status: 404 });
        return new Response(file.body.slice(), { status: 200, headers: { etag: file.etag } });
      case "PUT": {
        if (!folders.has(parent(path))) return new Response(null, { status: 409 });
        if (ifNoneMatch === "*" && file) return new Response(null, { status: 412 });
        if (ifMatch && (!file || file.etag !== ifMatch)) {
          return new Response(null, { status: file ? 412 : 404 });
        }
        const body = init.body;
        const bytes =
          typeof body === "string"
            ? new TextEncoder().encode(body)
            : new Uint8Array(body as ArrayBuffer);
        const etag = `"${++version}"`;
        files.set(path, { body: bytes, etag });
        return new Response(null, { status: file ? 204 : 201, headers: { etag } });
      }
      case "DELETE":
        if (!file) return new Response(null, { status: 404 });
        if (ifMatch && file.etag !== ifMatch) return new Response(null, { status: 412 });
        files.delete(path);
        return new Response(null, { status: 204 });
      default:
        return new Response(null, { status: 405 });
    }
  };
  return { fetcher, files, folders, log };
}

/** Replaces a file's text as another client would, with a new ETag. */
export function rewrite(dav: MemoryDav, path: string, text: string): void {
  const entry = dav.files.get(path);
  dav.files.set(path, {
    body: new TextEncoder().encode(text),
    etag: `"x${(entry?.etag ?? "").replace(/"/g, "")}"`,
  });
}
