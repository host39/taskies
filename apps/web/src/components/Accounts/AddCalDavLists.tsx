import type { Collection } from "@taskies/wasm/caldav";
import type { FormEvent } from "react";

type Props = {
  calendars: Collection[];
  picked: ReadonlySet<string>;
  busy: boolean;
  error?: string;
  toggle: (id: string, selected: boolean) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
};

export function AddCalDavLists({
  calendars,
  picked,
  busy,
  error,
  toggle,
  onCancel,
  onSubmit,
}: Props) {
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <fieldset>
        <legend className="text-base font-semibold">Task lists to sync</legend>
        <p className="mt-1 text-sm text-muted">
          Each list becomes a project in this account. Projects you add to the account later get a
          new list on the server.
        </p>
        {!calendars.length && (
          <p className="mt-2 text-sm text-faint">No task lists were found for this user.</p>
        )}
        <ul className="mt-2">
          {calendars.map((calendar) => (
            <li key={calendar.href}>
              <label className="flex min-h-12 cursor-pointer items-center gap-3 text-base">
                <span className="min-w-0 flex-1">
                  {calendar.name}
                  {calendar.readOnly && <span className="text-sm text-faint"> (read only)</span>}
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  className="pref-switch"
                  checked={picked.has(calendar.href)}
                  aria-checked={picked.has(calendar.href)}
                  onChange={(event) => {
                    toggle(calendar.href, event.target.checked);
                  }}
                />
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error}
        </p>
      )}
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy || !picked.size}>
          {busy ? "Adding Account…" : "Add Account"}
        </button>
      </div>
    </form>
  );
}
