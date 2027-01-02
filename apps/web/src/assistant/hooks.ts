// The AI helper's React side: the server-managed provider and how a page opens the helper.

import {
  conversationKey,
  grants,
  providerKey,
  type Scope,
  scopeVersion,
} from "@web/assistant/access";
import { Assistant, hiddenProjects } from "@web/assistant/assistant";
import type { Providers } from "@web/assistant/providers";
import { Toolbox } from "@web/assistant/tools";
import { useSync, useSyncState } from "@web/sync/hooks";
import type { Workspace } from "@web/workspace/workspace";
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

export type AssistantValue = { providers: Providers };

export const AssistantContext = createContext<AssistantValue | null>(null);

/** The providers; `null` where none are set up (tests of other screens). */
export function useAssistant(): AssistantValue | null {
  return useContext(AssistantContext);
}

const never = () => () => undefined;
const empty = () => undefined;

/** The current server-managed provider, if a signed-in server offers one. */
export function useProvider() {
  const providers = useAssistant()?.providers;
  const selected = providers?.selected ?? empty;
  return useSyncExternalStore(providers?.subscribe ?? never, selected, selected);
}

const idle = () => false;

export function useHelperLoading(): boolean {
  const providers = useAssistant()?.providers;
  const loading = providers?.isLoading ?? idle;
  return useSyncExternalStore(providers?.subscribe ?? never, loading, loading);
}

export function useHelperReady(): boolean {
  return useProvider() !== undefined;
}

export type Session = { key: string; read: () => Scope };

/** Pin an open chat to the account, server and provider displayed to the person. */
export function useSession(): Session | undefined {
  const sync = useSync();
  const providers = useAssistant()?.providers;
  const provider = useProvider();
  const { accounts } = useSyncState();
  const source = accounts.find((account) => account.id === provider?.id);
  const key = provider && source ? providerKey(source, provider) : undefined;
  return useMemo(() => {
    if (!sync || !providers || !provider || !key) return;
    return {
      key,
      read: () => {
        const current = sync.getState().accounts;
        const owner = current.find((account) => account.id === provider.id);
        if (!owner || providers.selected() !== provider || key !== providerKey(owner, provider)) {
          throw new Error("The helper account changed. Reopen the helper.");
        }
        return { source: owner, accounts: current, allowed: grants(key), hidden: hiddenProjects() };
      },
    };
  }, [key, providers, provider, sync]);
}

export async function openAssistant(workspace: Workspace, session: Session): Promise<Assistant> {
  const tools = await import(/* webpackChunkName: "assistant-tools" */ "@taskies/wasm/tools");
  await tools.loadTools();
  return new Assistant(
    new Toolbox(workspace, tools.answerMcp, session.read),
    conversationKey(session.key),
    () => scopeVersion(session.read())
  );
}
