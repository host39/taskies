// A sign-in is made for one server (rsauth ADR-027, `docs/sync.md`): what the device sends is bound
// to the address it sends it to, so a dishonest server cannot pass it on to another one. The address
// is the one this device uses, never one a server named.

/** `value` bound to the server at `url`: base64url(SHA-256(origin, a line feed, `value`)). */
export async function bindToServer(url: string, value: string): Promise<string> {
  const input = new TextEncoder().encode(`${new URL(url).origin}\n${value}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
