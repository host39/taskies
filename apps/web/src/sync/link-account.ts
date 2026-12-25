import type { Connection } from "@web/sync/link-state";
import { Peer, type PeerApp, PeerError } from "@web/sync/peer";

export const inactive = () => new PeerError("Sync an unencrypted Taskies account first.");
export const different = () =>
  new PeerError("Reconnect using the original server and account.", 403);

/** Ends a session at a peer server; one it cannot end now expires there. */
export async function signOut(server: string, token: string, app: PeerApp) {
  const peer = new Peer(server, new AbortController().signal, undefined, app);
  await peer.logout(token).catch(() => undefined);
}

export function sameAccount(
  link: Pick<Connection, "taskies" | "owner" | "server">,
  taskies: string,
  owner: string,
  server: string
) {
  return link.taskies === taskies && link.owner === owner && link.server === server;
}
