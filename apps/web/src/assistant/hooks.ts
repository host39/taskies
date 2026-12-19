// The AI helper's React side: the server-managed provider and how a page opens the helper.

import { Assistant, hiddenProjects } from "@web/assistant/assistant";
import type { Providers } from "@web/assistant/providers";
import { Toolbox } from "@web/assistant/tools";
import type { Workspace } from "@web/workspace/workspace";
import { createContext, useContext, useSyncExternalStore } from "react";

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

/**
 * Loads the tools module on demand and opens the helper with the saved conversation. The hidden
 * projects are read now, so a change in the settings applies the next time a page opens it.
 */
export async function openAssistant(workspace: Workspace): Promise<Assistant> {
  const tools = await import("@taskies/wasm/tools");
  await tools.loadTools();
  return new Assistant(new Toolbox(workspace, tools.answerMcp, hiddenProjects()));
}
