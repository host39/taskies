import type { Account } from "@taskies/wasm";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { useProof } from "@web/components/Accounts/useProof";
import { useReauth } from "@web/components/Accounts/useReauth";
import { confirmed, stepped, wipe } from "@web/sync/auth";
import { useSync } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";

/** Asks for the second step that the server wants for an action, and the `dialog` to render. */
export function useStepped(account: Account) {
  const sync = useSync();
  const token = sync?.secret(account.id) ?? "";
  const { ask, dialog } = useProof(account.url, token);
  const step = <T,>(action: () => Promise<T>) => {
    const session = sync?.secret(account.id) ?? "";
    return stepped(account.url, session, (again) => ask(again, session), action);
  };
  return { step, dialog };
}

export function useVaultAuthorization(account: Account, explanation: string) {
  const sync = useSync();
  const { step, dialog } = useStepped(account);
  const reauth = useReauth(account.url, sync?.secret(account.id) ?? "", false, {
    explanation,
    signInAgain: (onDone, onCancel) => (
      <TaskiesSignIn
        again
        url={account.url}
        intent={{ kind: "again", account: account.id }}
        onCancel={onCancel}
        onToken={async (token, keys) => {
          if (!sync) return;
          try {
            await sync.setSecret(account.id, token, account.url);
            if (keys) await autoUnlock(sync, account.id, keys);
            onDone();
          } finally {
            if (keys) wipe(keys);
          }
        }}
      />
    ),
  });
  return {
    authorize: <T,>(action: () => Promise<T>) => confirmed(reauth.confirm, () => step(action)),
    dialog: (
      <>
        {dialog}
        {reauth.dialog}
      </>
    ),
  };
}
