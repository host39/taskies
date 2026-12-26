// A disposable MCP client. The browser handles sign-in, and the client receives only its
// own OAuth callback on a fresh loopback port.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";

export async function connect(base, callback, signIn) {
  assert.equal(new URL(base).hostname, "127.0.0.1");
  async function post(path, body, token) {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    if (!(body instanceof URLSearchParams)) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body);
    }
    const response = await fetch(base + path, { method: "POST", headers, body, redirect: "error" });
    assert(response.ok, `${path} returned ${response.status}`);
    return response.json();
  }

  callback.listen(0, "127.0.0.1");
  await once(callback, "listening");
  const redirect = `http://127.0.0.1:${callback.address().port}/callback`;
  const { client_id } = await post("/register", {
    client_name: "Browser test",
    redirect_uris: [redirect],
  });
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const params = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    state,
    response_type: "code",
    resource: `${base}/mcp`,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const returned = once(callback, "request");
  await signIn(`${base}/authorize?${params}`);
  const [request] = await returned;
  const { pathname, searchParams } = new URL(request.url, redirect);
  assert.equal(pathname, "/callback");
  assert.equal(searchParams.get("state"), state);
  assert.equal(searchParams.get("iss"), base);
  assert(searchParams.has("code"));
  const { access_token } = await post(
    "/token",
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id,
      redirect_uri: redirect,
      code: searchParams.get("code"),
      code_verifier: verifier,
    })
  );
  assert(access_token);
  return async (id, name, args) => {
    const answer = await post(
      "/mcp",
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      },
      access_token
    );
    assert.equal(answer.result?.isError, false, name);
    return answer.result.structuredContent;
  };
}
