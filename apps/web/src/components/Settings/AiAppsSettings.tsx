import { PrefBlock, PrefGroup, PrefItem, PrefSwitch, Prefs } from "@web/components/Settings/Pref";
import { clientConfig, type McpServer, mcpEnabled, startMcp, stopMcp } from "@web/mcp";
import { useReminders } from "@web/reminders/hooks";
import { useWorkspace } from "@web/workspace/hooks";
import { useEffect, useState } from "react";
import { LuBot } from "react-icons/lu";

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
    <Prefs>
      <PrefGroup label="AI Apps">
        <PrefSwitch
          icon={<LuBot aria-hidden size={24} />}
          title="Allow AI Apps (MCP)"
          summary="They can read and change the tasks on this device"
          checked={server !== null}
          onChange={toggle}
        />
        {error && <PrefItem tone="danger" title={error} />}
      </PrefGroup>
      {server && (
        <PrefGroup title="Connect an AI App" note="Paste this into your AI app's MCP settings.">
          <PrefBlock>
            <pre className="overflow-x-auto rounded-xl bg-canvas p-3 text-xs">
              {clientConfig(server)}
            </pre>
          </PrefBlock>
        </PrefGroup>
      )}
    </Prefs>
  );
}
