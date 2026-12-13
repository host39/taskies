// The dedicated worker of passphrase work (Argon2id, about a second), so unlocking, turning
// encryption on, and setting a new passphrase do not freeze the page. One worker serves one call;
// the page terminates it once the answer arrives.

import { type Command, run } from "@web/sync/passphrase/protocol";

globalThis.addEventListener("message", (event: MessageEvent<Command>) => {
  void run(event.data).then((reply) => globalThis.postMessage(reply));
});
