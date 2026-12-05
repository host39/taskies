import type { Account } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { useSync } from "@web/sync/hooks";
import { type FormEvent, useId, useState } from "react";

type RenameDialogProps = { open: boolean; account: Account; onClose: () => void };

/** Renames an account: the name the sidebar and settings show. Nothing changes on the server. */
export function RenameDialog({ open, account, onClose }: RenameDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={`Rename ${account.name}`}
      className="md:w-[min(26rem,calc(100vw-2rem))]"
    >
      {open && <NameForm account={account} onClose={onClose} />}
    </Dialog>
  );
}

function NameForm({ account, onClose }: { account: Account; onClose: () => void }) {
  const sync = useSync();
  const { run } = useUi();
  const [name, setName] = useState(account.name);
  const id = useId();

  const save = (event: FormEvent) => {
    event.preventDefault();
    onClose();
    const next = name.trim();
    if (!sync || !next || next === account.name) return;
    run(() => sync.renameAccount(account.id, next));
  };

  return (
    <form onSubmit={save} className="space-y-3 p-5">
      <h2 className="text-base font-bold">Rename {account.name}</h2>
      <div>
        <label htmlFor={id} className="field-label">
          Name in the sidebar
        </label>
        <input
          id={id}
          data-autofocus
          required
          className="text-field"
          value={name}
          maxLength={120}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={!name.trim()}>
          Rename
        </button>
      </div>
    </form>
  );
}
