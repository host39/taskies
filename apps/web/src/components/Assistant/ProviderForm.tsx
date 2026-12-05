import { check, DEFAULTS } from "@web/assistant/providers";
import { type ProviderConfig, ProviderError, type ProviderKind } from "@web/assistant/types";
import { type FormEvent, useId, useState } from "react";

/** How each kind of provider is named in the settings. */
export const KIND_LABEL: Record<ProviderKind, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  compatible: "Self-hosted (OpenAI-compatible)",
};

const KINDS: ProviderKind[] = ["anthropic", "openai", "compatible"];

/** The form's fields; `id` is set while editing a saved provider. */
export type Draft = {
  id?: string;
  kind: ProviderKind;
  name: string;
  model: string;
  baseUrl: string;
  key: string;
};

/** A new provider's form, or a saved one's (the key is never shown; empty keeps it). */
export function toDraft(config?: ProviderConfig): Draft {
  if (config) {
    return { ...config, baseUrl: config.baseUrl ?? "", key: "" };
  }
  return withKind({ kind: "anthropic", name: "", model: "", baseUrl: "", key: "" }, "anthropic");
}

/** Switches the kind; fields still at the old kind's defaults take the new kind's. */
export function withKind(draft: Draft, kind: ProviderKind): Draft {
  const old = DEFAULTS[draft.kind];
  const next = DEFAULTS[kind];
  const keep = (value: string, previous?: string) => value.trim() !== "" && value !== previous;
  return {
    ...draft,
    kind,
    name: keep(draft.name, old.name) ? draft.name : next.name,
    model: keep(draft.model, old.model) ? draft.model : next.model,
    baseUrl: keep(draft.baseUrl, old.baseUrl) ? draft.baseUrl : (next.baseUrl ?? ""),
  };
}

/**
 * The provider to save and its key: `undefined` keeps the stored key. Throws a `ProviderError`
 * the form shows when a field is missing.
 */
export function toInput(
  draft: Draft,
  newId: () => string = () => crypto.randomUUID()
): { config: ProviderConfig; key?: string } {
  const baseUrl = draft.baseUrl.trim();
  const config: ProviderConfig = {
    id: draft.id ?? newId(),
    kind: draft.kind,
    name: draft.name.trim() || DEFAULTS[draft.kind].name,
    model: draft.model.trim(),
    ...(baseUrl ? { baseUrl } : {}),
  };
  check(config);
  const key = draft.key.trim();
  if (!key && !draft.id && draft.kind !== "compatible") {
    throw new ProviderError(`Enter your ${KIND_LABEL[draft.kind]} API key.`);
  }
  return { config, key: key || undefined };
}

type ProviderFormProps = {
  initial: Draft;
  onSave: (input: { config: ProviderConfig; key?: string }) => Promise<void>;
  onCancel: () => void;
};

/** Adds or edits a provider: kind, name, model, base URL and API key. */
export function ProviderForm({ initial, onSave, onCancel }: ProviderFormProps) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = useId();
  const editing = draft.id !== undefined;
  const set = (patch: Partial<Draft>) => setDraft((value) => ({ ...value, ...patch }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    let input: { config: ProviderConfig; key?: string };
    try {
      input = toInput(draft);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    setSaving(true);
    try {
      await onSave(input);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  const keyHelp =
    draft.kind === "compatible"
      ? "Most local servers need none."
      : editing
        ? "Leave empty to keep the saved key."
        : "Stays on this device.";

  return (
    <form onSubmit={submit} className="settings-card mt-3 space-y-3" aria-label="AI provider">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-kind`} className="field-label">
            Provider
          </label>
          <select
            id={`${id}-kind`}
            className="text-field"
            value={draft.kind}
            onChange={(event) => setDraft(withKind(draft, event.target.value as ProviderKind))}
          >
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABEL[kind]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-name`} className="field-label">
            Name
          </label>
          <input
            id={`${id}-name`}
            className="text-field"
            value={draft.name}
            placeholder={DEFAULTS[draft.kind].name}
            onChange={(event) => set({ name: event.target.value })}
          />
        </div>
        <div>
          <label htmlFor={`${id}-model`} className="field-label">
            Model
          </label>
          <input
            id={`${id}-model`}
            className="text-field"
            value={draft.model}
            required
            onChange={(event) => set({ model: event.target.value })}
          />
        </div>
        <div>
          <label htmlFor={`${id}-url`} className="field-label">
            Base URL{draft.kind === "compatible" ? "" : " (optional)"}
          </label>
          <input
            id={`${id}-url`}
            type="url"
            className="text-field"
            value={draft.baseUrl}
            required={draft.kind === "compatible"}
            placeholder={DEFAULTS[draft.kind].baseUrl ?? "Default"}
            onChange={(event) => set({ baseUrl: event.target.value })}
          />
        </div>
      </div>
      <div>
        <label htmlFor={`${id}-key`} className="field-label">
          API key{draft.kind === "compatible" ? " (optional)" : ""}
        </label>
        <input
          id={`${id}-key`}
          type="password"
          autoComplete="off"
          className="text-field"
          value={draft.key}
          placeholder={editing ? "Saved key" : ""}
          aria-describedby={`${id}-key-help`}
          onChange={(event) => set({ key: event.target.value })}
        />
        <p id={`${id}-key-help`} className="mt-1 text-xs text-muted">
          {keyHelp}
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={saving}>
          {editing ? "Save" : "Add provider"}
        </button>
      </div>
    </form>
  );
}
