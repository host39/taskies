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
import { useUi } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import { projectOptions } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useCallback, useEffect, useId, useState } from "react";
import { LuPlus } from "react-icons/lu";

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
  const headingId = useId();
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
    <section aria-labelledby={headingId} className="mb-10">
      <div className="section-heading justify-between">
        <h2 id={headingId}>AI helper</h2>
        {!editing && (
          <button type="button" className="header-button" onClick={() => setEditing(toDraft())}>
            <LuPlus aria-hidden size={13} />
            Add provider
          </button>
        )}
      </div>
      <p className="mt-2 text-sm text-muted">
        Chat with an AI that reads and changes your tasks, with a provider you choose and pay for.
        The tasks you ask about are sent to that provider, unless it is self-hosted. API keys stay
        on this device: they are never synced and never put in backups.
      </p>

      {saved.providers.length > 0 && (
        <ul className="mt-3 space-y-2" aria-label="AI providers">
          {saved.providers.map((config) => (
            <li key={config.id} className="settings-card">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-semibold">
                    <span className="truncate">{config.name}</span>
                    {config.id === selected && (
                      <span className="rounded bg-accent/15 px-1.5 py-0.5 text-xs font-semibold text-accent-text">
                        Default
                      </span>
                    )}
                  </p>
                  <p className="text-xs break-all text-muted">
                    {[
                      KIND_LABEL[config.kind],
                      config.model,
                      config.baseUrl,
                      keys.has(config.id) ? "key saved" : undefined,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    className="chip"
                    disabled={tested?.id === config.id && tested.state === "testing"}
                    onClick={() => test(config)}
                  >
                    Test connection
                  </button>
                  {config.id !== selected && (
                    <button
                      type="button"
                      className="chip"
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
                    className="chip"
                    onClick={() => setEditing(toDraft(config))}
                  >
                    Edit
                  </button>
                  <button type="button" className="chip" onClick={() => setRemoving(config)}>
                    Remove
                  </button>
                </div>
              </div>
              {tested?.id === config.id && (
                <p
                  role="status"
                  className={`mt-2 text-sm ${tested.state === "failed" ? "text-overdue" : "text-muted"}`}
                >
                  {tested.state === "testing"
                    ? "Testing..."
                    : tested.state === "ok"
                      ? "The connection works."
                      : tested.text}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {saved.providers.length === 0 && !editing && (
        <p className="mt-3 text-sm text-faint">No AI provider yet.</p>
      )}
      {editing && (
        <ProviderForm
          key={editing.id ?? "new"}
          initial={editing}
          onSave={save}
          onCancel={() => setEditing(null)}
        />
      )}

      <fieldset className="mt-5">
        <legend className="field-label">Hide these projects from the helper</legend>
        <div className="mt-1 grid gap-1 sm:grid-cols-2">
          {projectOptions(projects).map((option) => (
            <label key={option.id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={hidden.has(option.id)}
                onChange={(event) => toggleHidden(option.id, event.target.checked)}
              />
              <span className="truncate whitespace-pre">{option.name}</span>
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-muted">
          The helper cannot read or change their tasks, sections or time.
        </p>
      </fieldset>

      <div className="mt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="field-label mb-0">Changes made by the helper</h3>
          <div className="flex gap-1">
            <button
              type="button"
              className="chip"
              disabled={!assistant || turns === 0}
              onClick={() => {
                assistant?.clearConversation();
                setTurns(0);
              }}
            >
              Clear conversation
            </button>
            <button
              type="button"
              className="chip"
              disabled={!assistant || actions.length === 0}
              onClick={() => {
                assistant?.clearActions();
                setActions([]);
              }}
            >
              Clear action log
            </button>
          </div>
        </div>
        {actions.length === 0 ? (
          <p className="mt-2 text-sm text-faint">No changes yet.</p>
        ) : (
          <ActionLog actions={actions} />
        )}
      </div>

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
    </section>
  );
}

/** The newest lines of the action log: when, which tool, what it did, applied or declined. */
export function ActionLog({ actions }: { actions: Action[] }) {
  const shown = actions.slice(-SHOWN).reverse();
  return (
    <ul className="mt-2 divide-y divide-line rounded-lg border border-line text-xs">
      {shown.map((action, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: the log only grows; lines never move
          key={`${action.at}-${index}`}
          className="flex flex-wrap items-baseline gap-x-2 px-3 py-1.5"
        >
          <time dateTime={new Date(action.at).toISOString()} className="text-faint">
            {new Date(action.at).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
          <span className="font-mono text-muted">{action.tool}</span>
          <span className="min-w-0 flex-1 truncate">{action.summary}</span>
          <span className={action.applied ? "text-muted" : "text-overdue"}>
            {action.applied ? "Applied" : "Declined"}
          </span>
        </li>
      ))}
    </ul>
  );
}
