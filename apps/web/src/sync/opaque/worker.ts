// The dedicated worker of OPAQUE password work (Argon2id, about half a second), so sign-in,
// sign-up, and new passwords do not freeze the page. One worker serves one flow; the page
// terminates it when the flow ends or fails.

import { type Command, serve } from "@web/sync/opaque/protocol";

const server = serve((reply, transfer) => globalThis.postMessage(reply, { transfer }));

globalThis.addEventListener("message", (event: MessageEvent<Command>) => {
  void server.handle(event.data);
});
