import type { Assistant } from "@web/assistant/assistant";
import { hiddenProjects, setHiddenProjects } from "@web/assistant/assistant";
import { openAssistant } from "@web/assistant/hooks";
import type { Action } from "@web/assistant/tools";
import { PrefButton, PrefGroup, PrefItem, PrefSwitch, Prefs } from "@web/components/Settings/Pref";
import { log } from "@web/logging";
import { projectOptions } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect, useState } from "react";
import { LuEyeOff, LuHistory, LuListX, LuMessageSquareX } from "react-icons/lu";

/** Most action log lines shown in the settings. */
const SHOWN = 20;

/**
 * The AI helper (#14): the projects it must not see, and the
 * conversation and action log kept on this device.
 */
export function AssistantSettings() {
  const workspace = useWorkspace();
  const { projects } = useWorkspaceState();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [assistant, setAssistant] = useState<Assistant | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [turns, setTurns] = useState(0);
  useEffect(() => setHidden(hiddenProjects()), []);

  useEffect(() => {
    let live = true;
    openAssistant(workspace)
      .then((opened) => {
        if (!live) return;
        setAssistant(opened);
        setActions(opened.current().actions);
        setTurns(opened.current().turns.length);
      })
      .catch((error: unknown) =>
        log("warn", "web.assistant.open.failed", { error: String(error) })
      );
    return () => {
      live = false;
    };
  }, [workspace]);

  const toggleHidden = (id: string, hide: boolean) => {
    const next = new Set(hidden);
    if (hide) next.add(id);
    else next.delete(id);
    setHiddenProjects(next);
    setHidden(next);
  };

  return (
    <Prefs>
      <PrefGroup title="Hide These Projects from the Helper">
        {projectOptions(projects).map((option) => (
          <PrefSwitch
            key={option.id}
            icon={<LuEyeOff aria-hidden size={24} />}
            title={<span className="whitespace-pre">{option.name}</span>}
            checked={hidden.has(option.id)}
            onChange={(hide) => toggleHidden(option.id, hide)}
          />
        ))}
      </PrefGroup>

      <PrefGroup title="Changes Made by the Helper">
        {actions.length === 0 ? (
          <PrefItem icon={<LuHistory aria-hidden size={24} />} title="No changes yet." />
        ) : (
          <ActionLog actions={actions} />
        )}
        <PrefButton
          icon={<LuMessageSquareX aria-hidden size={24} />}
          title="Clear Conversation"
          summary="Start the chat afresh"
          disabled={!assistant || turns === 0}
          onClick={() => {
            assistant?.clearConversation();
            setTurns(0);
          }}
        />
        <PrefButton
          icon={<LuListX aria-hidden size={24} />}
          title="Clear Action Log"
          summary="Forget the changes listed here"
          disabled={!assistant || actions.length === 0}
          onClick={() => {
            assistant?.clearActions();
            setActions([]);
          }}
        />
      </PrefGroup>
    </Prefs>
  );
}

/** The newest lines of the action log: when, which tool, what it did, applied or declined. */
export function ActionLog({ actions }: { actions: Action[] }) {
  const shown = actions.slice(-SHOWN).reverse();
  return shown.map((action, index) => (
    <PrefItem
      // biome-ignore lint/suspicious/noArrayIndexKey: the log only grows; lines never move
      key={`${action.at}-${index}`}
      icon={<span />}
      title={<span className="text-sm">{action.summary}</span>}
      summary={
        <>
          <time dateTime={new Date(action.at).toISOString()}>
            {new Date(action.at).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
          , <span className="font-mono">{action.tool}</span>
        </>
      }
      end={
        <span className={`shrink-0 text-sm ${action.applied ? "text-muted" : "text-overdue"}`}>
          {action.applied ? "Applied" : "Declined"}
        </span>
      }
    />
  ));
}
