/** Only messages written by the app belong in a saved link or its status. */
export class LinkIssue extends Error {}

type Status = "synced" | "syncing" | "paused" | "error" | "signedOut";

export function linkStatus(
  token: string | undefined,
  syncing: boolean,
  message?: string,
  paused = false
) {
  const status: Status = !token
    ? "signedOut"
    : paused
      ? "paused"
      : syncing
        ? "syncing"
        : message
          ? "error"
          : "synced";
  return { status, message };
}
