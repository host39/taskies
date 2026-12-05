import type { Assistant } from "@web/assistant/assistant";
import { hiddenProjects, setHiddenProjects } from "@web/assistant/assistant";
import { openAssistant, useAssistant } from "@web/assistant/hooks";
import { testConnection } from "@web/assistant/providers";
import type { Action } from "@web/assistant/tools";
import type { ProviderConfig } from "@web/assistant/types";
import {
  type Draft,
  KIND_LABEL,
  ProviderForm,
  toDraft,
} from "@web/components/Assistant/ProviderForm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import {
  PrefBlock,
  PrefButton,
  PrefGroup,
  PrefItem,
  PrefSwitch,
  Prefs,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import { projectOptions } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useCallback, useEffect, useState } from "react";
import { LuEyeOff, LuHistory, LuListX, LuMessageSquareX, LuPlus, LuSparkles } from "react-icons/lu";

/** The result of the last "Test connection" of a provider. */
type Tested = { id: string; state: "testing" | "ok" | "failed"; text?: string };

/** Most action log lines shown in the settings. */
const SHOWN = 20;

/**
 * The AI helper (#14): the providers on this device, the projects it must not see, and the
 * conversation and action log kept on this device.
 */
export function AssistantSettings() {
  const value = useAssistant();
  const workspace = useWorkspace();
  const { run } = useUi();
  const { projects } = useWorkspaceState();
  const [, setVersion] = useState(0);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<ProviderConfig | null>(null);
  const [tested, setTested] = useState<Tested | null>(null);
  const [keys, setKeys] = useState<ReadonlySet<string>>(new Set());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [assistant, setAssistant] = useState<Assistant | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [turns, setTurns] = useState(0);
  const providers = value?.providers;
  const saved = providers?.list() ?? { providers: [] };
  const selected = providers?.selected()?.id;
  const refresh = useCallback(() => setVersion((count) => count + 1), []);
  const listed = saved.providers.map((item) => item.id).join(",");

  // Local storage and the device's secrets are read after the first render, never on a server.
  useEffect(() => setHidden(hiddenProjects()), []);

  useEffect(() => {
    if (!providers || !listed) return;
    let live = true;
    Promise.all(
      listed.split(",").map(async (id) => ((await providers.hasKey(id)) ? id : null))
    ).then((ids) => live && setKeys(new Set(ids.filter((id) => id !== null))));
    return () => {
      live = false;
    };
  }, [providers, listed]);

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

  if (!providers) return null;

  const save = async ({ config, key }: { config: ProviderConfig; key?: string }) => {
    await providers.put(config, key);
    setEditing(null);
    setTested(null);
    if (key) setKeys((ids) => new Set([...ids, config.id]));
    refresh();
  };

  const remove = async (config: ProviderConfig) => {
    setRemoving(null);
    await providers.remove(config.id);
    refresh();
  };

  const test = async (config: ProviderConfig) => {
    setTested({ id: config.id, state: "testing" });
    try {
      await testConnection(await providers.open(config));
      setTested({ id: config.id, state: "ok" });
    } catch (error) {
      setTested({
        id: config.id,
        state: "failed",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const toggleHidden = (id: string, hide: boolean) => {
    const next = new Set(hidden);
    if (hide) next.add(id);
    else next.delete(id);
    setHiddenProjects(next);
    setHidden(next);
  };

  return (
    <Prefs>
      <PrefGroup
        title="Providers"
        note="Chat with an AI that reads and changes your tasks. The tasks you ask about are sent to the provider you choose and pay for, unless it is self-hosted. API keys stay on this device: they are never synced and never put in backups."
      >
        {saved.providers.map((config) => (
          <PrefBlock key={config.id}>
            <div className="flex items-center gap-4">
              <span className="pref-icon">
                <LuSparkles aria-hidden size={24} />
              </span>
              <span className="pref-text">
                <span className="pref-label flex items-center gap-2">
                  <span className="truncate">{config.name}</span>
                  {config.id === selected && <span className="pref-badge">Default</span>}
                </span>
                <span className="pref-summary break-all">
                  {[
                    KIND_LABEL[config.kind],
                    config.model,
                    config.baseUrl,
                    keys.has(config.id) ? "key saved" : undefined,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </span>
              </span>
            </div>
            <div className="flex flex-wrap gap-2 pl-10">
              <button
                type="button"
                className="pref-chip"
                disabled={tested?.id === config.id && tested.state === "testing"}
                onClick={() => test(config)}
              >
                Test connection
              </button>
              {config.id !== selected && (
                <button
                  type="button"
                  className="pref-chip"
                  onClick={() => {
                    providers.select(config.id);
                    refresh();
                  }}
                >
                  Make default
                </button>
              )}
              <button
                type="button"
                className="pref-chip"
                aria-label={`Edit ${config.name}`}
                onClick={() => setEditing(toDraft(config))}
              >
                Edit
              </button>
              <button
                type="button"
                className="pref-chip text-overdue"
                aria-label={`Remove ${config.name}`}
                onClick={() => setRemoving(config)}
              >
                Remove
              </button>
            </div>
            {tested?.id === config.id && (
              <p
                role="status"
                className={`pl-10 text-sm ${tested.state === "failed" ? "text-overdue" : "text-muted"}`}
              >
                {tested.state === "testing"
                  ? "Testing..."
                  : tested.state === "ok"
                    ? "The connection works."
                    : tested.text}
              </p>
            )}
          </PrefBlock>
        ))}
        {editing ? (
          <PrefBlock>
            <ProviderForm
              key={editing.id ?? "new"}
              initial={editing}
              onSave={save}
              onCancel={() => setEditing(null)}
            />
          </PrefBlock>
        ) : (
          <PrefButton
            icon={<LuPlus aria-hidden size={24} />}
            tone="accent"
            title="Add provider"
            summary={saved.providers.length === 0 ? "No AI provider yet." : undefined}
            onClick={() => setEditing(toDraft())}
          />
        )}
      </PrefGroup>

      <PrefGroup
        title="Hide these projects from the helper"
        note="The helper cannot read or change their tasks, sections or time."
      >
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

      <PrefGroup title="Changes made by the helper">
        {actions.length === 0 ? (
          <PrefItem icon={<LuHistory aria-hidden size={24} />} title="No changes yet." />
        ) : (
          <ActionLog actions={actions} />
        )}
        <PrefButton
          icon={<LuMessageSquareX aria-hidden size={24} />}
          title="Clear conversation"
          summary="Start the chat afresh"
          disabled={!assistant || turns === 0}
          onClick={() => {
            assistant?.clearConversation();
            setTurns(0);
          }}
        />
        <PrefButton
          icon={<LuListX aria-hidden size={24} />}
          title="Clear action log"
          summary="Forget the changes listed here"
          disabled={!assistant || actions.length === 0}
          onClick={() => {
            assistant?.clearActions();
            setActions([]);
          }}
        />
      </PrefGroup>

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? "provider"}?`}
        confirm="Remove"
        onConfirm={() => {
          if (removing) run(() => remove(removing));
        }}
        onCancel={() => setRemoving(null)}
      >
        Its API key is deleted from this device.
      </ConfirmDialog>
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
