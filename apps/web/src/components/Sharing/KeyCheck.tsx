import type { PersonKey } from "@web/sync/groups";
import { type FormEvent, type ReactNode, useId, useState } from "react";

/** A code to read out: six groups of five digits. */
export function KeyCode({ code }: { code: string }) {
  return <code className="block font-mono text-sm tracking-wide tabular-nums">{code}</code>;
}

/**
 * Asks to compare a person's code before this account trusts their key. Only the comparison
 * shows that the server did not put another key in between.
 */
export function KeyCheck({
  name,
  person,
  confirm,
  busy,
  children,
  onAccept,
  onCancel,
}: {
  name: string;
  person: PersonKey;
  confirm: string;
  busy: boolean;
  children?: ReactNode;
  onAccept: (verified: boolean) => void;
  onCancel?: () => void;
}) {
  const id = useId();
  const [compared, setCompared] = useState(false);
  const changed = person.familiarity === "changed";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onAccept(compared);
  };

  return (
    <form
      onSubmit={submit}
      aria-label={`Check the code of ${name}`}
      className="space-y-3 rounded-lg border border-line p-3 text-sm"
    >
      {children}
      {changed && (
        <p role="alert" className="text-overdue">
          The key of {name} changed. They may have replaced it, or someone may be posing as them.
          Compare the code before you go on.
        </p>
      )}
      <p>Ask {name}, in person or on a call, to read out their code. It has to be this one:</p>
      <KeyCode code={person.code} />
      <label htmlFor={id} className="flex items-center gap-2 pointer-coarse:min-h-11">
        <input
          id={id}
          type="checkbox"
          checked={compared}
          onChange={(event) => setCompared(event.target.checked)}
        />
        We compared the codes and they match
      </label>
      <div className="flex gap-2">
        <button type="submit" className="primary-button" disabled={busy || (changed && !compared)}>
          {confirm}
        </button>
        {onCancel && (
          <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>
            Not Now
          </button>
        )}
      </div>
    </form>
  );
}
