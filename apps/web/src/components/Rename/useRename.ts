import { type ComponentProps, type FormEvent, useState } from "react";

export function useRename(name: string, save: (name: string) => Promise<boolean>) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(name);

  const start = () => {
    setDraft(name);
    setEditing(true);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!editing || saving) return;
    const next = draft.trim();
    if (!next || next === name) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      if (await save(next)) setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const input: ComponentProps<"input"> = {
    value: draft,
    readOnly: saving,
    onFocus: (event) => event.target.select(),
    onChange: (event) => setDraft(event.target.value),
    onBlur: () => void submit(),
    onKeyDown: (event) => {
      if (event.key !== "Escape" || saving) return;
      event.preventDefault();
      setEditing(false);
    },
  };

  return { editing, start, submit, input };
}
