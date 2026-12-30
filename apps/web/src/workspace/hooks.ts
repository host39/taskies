import type { State, Workspace } from "@web/workspace/workspace";
import { createContext, useContext, useSyncExternalStore } from "react";

export const WorkspaceContext = createContext<Workspace | null>(null);

export function useWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) {
    throw new Error("useWorkspace needs a WorkspaceContext provider");
  }
  return workspace;
}

/** The current state; re-renders on every change. */
export function useWorkspaceState(): State {
  const workspace = useWorkspace();
  return useSyncExternalStore(workspace.subscribe, workspace.getState, workspace.getState);
}

/** Subscribes to an individual value or a stored row with stable identity. */
export function useWorkspaceValue<T>(select: (state: State) => T): T {
  const workspace = useWorkspace();
  const read = () => select(workspace.getState());
  return useSyncExternalStore(workspace.subscribe, read, read);
}
