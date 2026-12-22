import { createProject } from "@taskies/wasm";
import { message } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { newId } from "@web/ids";
import {
  davxConnected,
  davxLists,
  davxProviders,
  davxState,
  type ProviderList,
} from "@web/sync/davx";
import { useSync, useSyncState } from "@web/sync/hooks";
import { useEffect, useState } from "react";

type Provider = Awaited<ReturnType<typeof davxProviders>>[number];

export function AddDavx({ onDone }: { onDone: (connected?: string) => void }) {
  const sync = useSync();
  const { accounts } = useSyncState();
  const [providers, setProviders] = useState<Provider[]>();
  const [provider, setProvider] = useState<Provider>();
  const [lists, setLists] = useState<ProviderList[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const blocked = sync?.plainBlocked("davx");

  useEffect(() => {
    let active = true;
    void davxProviders().then(
      (found) => {
        if (active) setProviders(found);
      },
      (reason) => {
        if (active) setError(message(reason));
      }
    );
    return () => {
      active = false;
    };
  }, []);

  async function select(next: Provider) {
    setBusy(true);
    setError("");
    try {
      const found = await davxLists(next.id);
      setProvider(next);
      setLists(found);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  async function connect(list: ProviderList) {
    if (!provider || !sync) return;
    setBusy(true);
    setError("");
    try {
      const name = list.name || "DAVx⁵";
      const project = createProject({ name, order: Date.now() }, newId(), Date.now());
      await sync.addAccount(
        { kind: "davx", name, url: "", username: list.account, order: 0 },
        undefined,
        davxState(provider.id, list, project.id),
        { projects: { put: [project] } }
      );
      onDone(name);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <h2 className="font-semibold">Connect DAVx⁵</h2>
      <p className="text-sm text-muted">
        Set up your account in DAVx⁵ and enable task sync to OpenTasks or jtx Board. Choose a synced
        list below to add it as a project.
      </p>
      {blocked && <StatusNotice tone="error">{blocked}</StatusNotice>}
      {error && <StatusNotice tone="error">{error}</StatusNotice>}
      {!blocked && !providers && !error && (
        <StatusNotice tone="loading">Checking Task Providers…</StatusNotice>
      )}
      {!blocked && providers?.length === 0 && (
        <p role="status">Install OpenTasks or jtx Board, then try again.</p>
      )}
      {!blocked &&
        !lists &&
        providers?.map((item) => (
          <button
            type="button"
            className="secondary-button self-start"
            key={item.id}
            disabled={busy}
            onClick={() => void select(item)}
          >
            {item.name}
          </button>
        ))}
      {!blocked && lists && provider && (
        <>
          {lists.length === 0 && <p role="status">No DAVx⁵ task lists are available.</p>}
          {lists.map((list) => {
            const connected = accounts.some(
              (account) =>
                account.kind === "davx" && davxConnected(account.state, provider.id, list)
            );
            return (
              <button
                type="button"
                className="secondary-button justify-between"
                key={JSON.stringify([list.account, list.id])}
                disabled={busy || connected}
                onClick={() => void connect(list)}
              >
                <span>{list.name}</span>
                <span className="text-xs text-muted">
                  {connected ? "Connected" : list.writable ? list.account : "Read Only"}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            className="secondary-button self-start"
            disabled={busy}
            onClick={() => setLists(undefined)}
          >
            Choose Provider
          </button>
        </>
      )}
      <button
        type="button"
        className="secondary-button self-end"
        disabled={busy}
        onClick={() => onDone()}
      >
        Cancel
      </button>
    </div>
  );
}
