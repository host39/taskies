// Every message goes through the Taskies server, which answers in its own words when it or the
// provider refuses one.

import { errorResponseSchema } from "@taskies/contracts";
import { ProviderError } from "@web/assistant/types";

/** The Taskies server gave no answer. */
export const UNREACHABLE =
  "Could not reach the Taskies server. Check the connection and try again.";

/** Why a message got no reply: what the Taskies server said in `body`, or else its `status`. */
export function refusal(status: number, body: unknown): ProviderError {
  if (status === 413) {
    return new ProviderError("This message is too long for the AI helper. Send a shorter one.");
  }
  const reason = errorResponseSchema.safeParse(body).data?.error;
  return new ProviderError(reason ?? `The Taskies server answered with ${status}.`);
}
