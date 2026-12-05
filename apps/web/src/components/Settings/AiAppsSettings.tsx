import { clientConfig, type McpServer, mcpEnabled, startMcp, stopMcp } from "@web/mcp";
import { useReminders } from "@web/reminders/hooks";
import { useWorkspace } from "@web/workspace/hooks";
import { useEffect, useState } from "react";

/** AI apps on this computer (desktop MCP, `docs/mcp.md`): on or off, and how to connect one. */
export function AiAppsSettings() {
  const workspace = useWorkspace();
  const value = useReminders();
  const [server, setServer] = useState<McpServer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const desktop = value?.platform === "desktop";

  useEffect(() => {
    if (!desktop || !mcpEnabled()) return;
    let live = true;
    startMcp(workspace)
      .then((next) => live && setServer(next))
      .catch((reason: unknown) => live && setError(String(reason)));
    return () => {
      live = false;
    };
  }, [desktop, workspace]);

  if (!desktop) return null;

  const toggle = async (on: boolean) => {
    setError(null);
    try {
      if (on) setServer(await startMcp(workspace));
      else {
        await stopMcp();
        setServer(null);
      }
    } catch (reason) {
      setError(String(reason));
    }
  };

  return (
    <section aria-labelledby="ai-apps" className="mb-10">
      <h2 id="ai-apps" className="section-heading">
        AI apps
      </h2>
      <label className="mt-3 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={server !== null}
          onChange={(event) => toggle(event.target.checked)}
          aria-describedby="ai-apps-help"
        />
        <span>
          Let AI apps on this computer use Taskies (MCP)
          <span id="ai-apps-help" className="block text-xs text-muted">
            They can read, add and change tasks on this device, also local, CalDAV and encrypted
            ones. Every change can be undone. Only apps running under your account can connect.
          </span>
        </span>
      </label>
      {error && <p className="mt-2 text-sm text-overdue">{error}</p>}
      {server && (
        <div className="mt-3 text-sm">
          <p className="text-muted">
            Add this to your AI app's MCP settings (for example Claude Desktop). Taskies must be
            running.
          </p>
          <pre className="mt-2 overflow-x-auto rounded-md bg-black/5 p-3 text-xs dark:bg-white/10">
            {clientConfig(server)}
          </pre>
        </div>
      )}
    </section>
  );
}
