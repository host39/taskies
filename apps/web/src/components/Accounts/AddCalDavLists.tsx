import type { Collection } from "@taskies/wasm/caldav";
import { useState } from "react";

type Props = {
  calendars: Collection[];
  busy: boolean;
  error?: string;
  onChoose: (chosen: Collection[]) => Promise<void>;
  onCancel: () => void;
};

export function AddCalDavLists({ calendars, busy, error, onCancel, onChoose }: Props) {
  const [picked, setPicked] = useState(
    () => new Set(calendars.filter(({ readOnly }) => !readOnly).map(({ href }) => href))
  );
  const toggle = (id: string, selected: boolean) => {
    const next = new Set(picked);
    if (selected) next.add(id);
    else next.delete(id);
    setPicked(next);
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void onChoose(calendars.filter(({ href }) => picked.has(href)));
      }}
      className="space-y-3"
    >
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
