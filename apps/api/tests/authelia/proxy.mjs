// Loopback test proxy with the same route split as the documented forward-auth deployment.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";

const directory = process.argv[2];
const origin = "https://127.0.0.1:5488";
const api = "http://127.0.0.1:5486";
const web = "http://127.0.0.1:5487";
const portal = "https://127.0.0.1:5485/api/authz/forward-auth";
const tls = {
  key: readFileSync(join(directory, "server.key")),
  cert: readFileSync(join(directory, "server.pem")),
};

async function verified(request) {
  return fetch(portal, {
    redirect: "manual",
    headers: {
      cookie: request.headers.cookie ?? "",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": new URL(origin).host,
      "x-forwarded-proto": "https",
      "x-forwarded-uri": request.url,
      "x-forwarded-method": request.method,
    },
  });
}

function relay(incoming, response, destination, headers) {
  headers.host = new URL(destination).host;
  const upstream = request(
    new URL(incoming.url, destination),
    { method: incoming.method, headers, localAddress: "127.0.0.2" },
    (reply) => {
      response.writeHead(reply.statusCode, reply.headers);
      reply.pipe(response);
    }
  );
  upstream.on("error", () => response.writeHead(502).end());
  incoming.pipe(upstream);
}

async function authorize(incoming, response, headers, exchange) {
  const identity = await verified(incoming);
  await identity.body?.cancel();
  if (!identity.ok) {
    const location = identity.headers.get("location");
    response.writeHead(identity.status, location ? { location } : {}).end();
    return false;
  }
  if (!exchange) return true;
  const user = identity.headers.get("remote-user");
  if (!user) {
    response.writeHead(502).end();
    return false;
  }
  headers["remote-user"] = user;
  const name = identity.headers.get("remote-name");
  if (name) headers["remote-name"] = name;
  return true;
}

async function serve(incoming, response) {
  const target = new URL(incoming.url, origin);
  if (target.origin !== origin) {
    response.writeHead(400).end();
    return;
  }
  const headers = { ...incoming.headers };
  for (const name of ["remote-user", "remote-name", "remote-email", "remote-groups"]) {
    delete headers[name];
  }

  const backend = target.pathname.startsWith("/api/") || target.pathname.startsWith("/health");
  const exchange = target.pathname.startsWith("/api/auth/forward/");
  if ((!backend || exchange) && !(await authorize(incoming, response, headers, exchange))) return;
  relay(incoming, response, backend ? api : web, headers);
}

createServer(tls, (incoming, response) => {
  void serve(incoming, response).catch(() => response.writeHead(502).end());
}).listen(5488, "127.0.0.1");
