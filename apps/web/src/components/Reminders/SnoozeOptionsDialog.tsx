import type { SnoozeChoice } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { message } from "@web/components/Shell/ui";
import type { SnoozeRequest } from "@web/reminders/reminders";
import { localDateTime } from "@web/views/dates";
import { useId, useState } from "react";

type SnoozeOptionsProps = {
  request: SnoozeRequest | null;
  title?: string;
  onChoose: (request: SnoozeRequest, choice: SnoozeChoice) => Promise<void>;
  onClose: (request: SnoozeRequest) => void;
};

export function SnoozeOptionsDialog({ request, title, onChoose, onClose }: SnoozeOptionsProps) {
  const [saving, setSaving] = useState(false);
  const close = () => {
    if (request && !saving) onClose(request);
  };

  return (
    <Dialog
      open={request !== null}
      onClose={close}
      label="Snooze Options"
      className="md:w-[min(26rem,calc(100vw-2rem))]"
    >
      {request && (
        <SnoozeFields
          key={request.notificationId ?? `${request.taskId}:${request.occurrence ?? ""}`}
          title={title}
          saving={saving}
          onCancel={close}
          onChoose={async (choice) => {
            setSaving(true);
            try {
              await onChoose(request, choice);
              onClose(request);
            } finally {
              setSaving(false);
            }
          }}
        />
      )}
    </Dialog>
  );
}

type SnoozeFieldsProps = {
  title?: string;
  saving: boolean;
  onChoose: (choice: SnoozeChoice) => Promise<void>;
  onCancel: () => void;
};

function SnoozeFields({ title, saving, onChoose, onCancel }: SnoozeFieldsProps) {
  const dateId = useId();
  const [date, setDate] = useState("");
  const [error, setError] = useState("");
  const choose = async (choice: SnoozeChoice) => {
    setError("");
    try {
      await onChoose(choice);
    } catch (reason) {
      setError(message(reason));
    }
  };

  return (
    <div className="space-y-4 p-5" aria-busy={saving}>
      <header className="space-y-1">
        <h2 className="text-base font-bold">Snooze Options</h2>
        {title && <p className="wrap-anywhere text-sm text-muted">{title}</p>}
      </header>
      <div className="grid gap-2 min-[380px]:grid-cols-2">
        <button
          type="button"
          className="secondary-button min-h-11 justify-center"
          disabled={saving}
          onClick={() => choose({ kind: "oneHour" })}
        >
          1 Hour
        </button>
        <button
          type="button"
          className="secondary-button min-h-11 flex-col justify-center py-2"
          disabled={saving}
          aria-label="Tomorrow at Your Reminder Time"
          onClick={() => choose({ kind: "tomorrow" })}
        >
          Tomorrow
          <span className="text-xs font-normal text-muted">At your reminder time</span>
        </button>
      </div>
      <form
        className="space-y-2 border-t border-line pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!date || saving) return;
          choose({ kind: "custom", at: date.length === 16 ? `${date}:00` : date });
        }}
      >
        <label htmlFor={dateId} className="block text-sm font-medium">
          Custom Date and Time
        </label>
        <input
          id={dateId}
          className="text-field min-h-11 w-full min-w-0"
          type="datetime-local"
          value={date}
          min={localDateTime(new Date()).slice(0, 16)}
          required
          disabled={saving}
          onChange={(event) => setDate(event.target.value)}
        />
        {error && (
          <p role="alert" className="text-sm text-overdue">
            {error}
          </p>
        )}
        <div className="sheet-actions pt-2">
          <button
            type="button"
            className="secondary-button"
            disabled={saving}
            onClick={onCancel}
            data-autofocus
          >
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={!date || saving}>
            {saving ? "Saving…" : "Snooze"}
          </button>
        </div>
      </form>
    </div>
  );
}
