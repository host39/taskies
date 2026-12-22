import type { Account } from "@taskies/wasm";
import { useSync } from "@web/sync/hooks";
import { Sharing } from "@web/sync/shares";
import { useMemo } from "react";

/** The server's client for the people in an account's lists; none while it is signed out. */
export function useSharing(account: Account): Sharing | undefined {
  const token = useSync()?.secret(account.id);
  return useMemo(() => (token ? new Sharing(account.url, token) : undefined), [account.url, token]);
}
