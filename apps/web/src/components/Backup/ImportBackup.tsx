import type { Mode, OpenedBackup, Plan, Tally } from "@taskies/wasm/backup";
import {
  collectionName,
  collectionOrder,
  formatSize,
  loadBackupModule,
  nextFrame,
} from "@web/components/Backup/backup";
import { PrefBlock, PrefGroup, PrefItem, PrefOption } from "@web/components/Settings/Pref";
import { message } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { INBOX, pick } from "@web/workspace/workspace";
import { type ChangeEvent, type FormEvent, useId, useMemo, useRef, useState } from "react";
import { LuFileArchive, LuTriangleAlert, LuUpload } from "react-icons/lu";

type BackupModule = Awaited<ReturnType<typeof loadBackupModule>>;
type Picked = { name: string; size: number; bytes: Uint8Array };
type Stage = "idle" | "working" | "password" | "preview" | "done";

/** The word a replace import asks to be typed. */
export const CONFIRM_WORD = "REPLACE";

function total(tally: Tally | undefined): number {
  return tally ? tally.added + tally.updated + tally.removed : 0;
}

/** "3 tasks added, 1 updated" for the result line. */
function summary(plan: Plan): string {
  const parts = collectionOrder(Object.keys(plan.report.collections))
    .map((name) => {
      const tally = plan.report.collections[name];
      if (!tally || total(tally) === 0) return null;
      const bits = [
        tally.added && `${tally.added} added`,
        tally.updated && `${tally.updated} updated`,
        tally.removed && `${tally.removed} removed`,
      ].filter(Boolean);
      return `${collectionName(name)}: ${bits.join(", ")}`;
    })
    .filter(Boolean);
  return parts.length ? `${parts.join("; ")}.` : "Nothing needed to change.";
}

/** "Import backup": pick a file, unlock it, preview it, choose merge or replace, import. */
export function ImportBackup() {
  const workspace = useWorkspace();
  const state = useWorkspaceState();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [step, setStep] = useState("");
  const [file, setFile] = useState<Picked | null>(null);
  const [password, setPassword] = useState("");
  const [module, setModule] = useState<BackupModule | null>(null);
  const [opened, setOpened] = useState<OpenedBackup | null>(null);
  const [mode, setMode] = useState<Mode>("merge");
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  // Recomputed when the data changes, so the preview always matches what an import would do.
  const plan = useMemo(() => {
    if (!module || !opened) return null;
    return module.planImport(opened.data, pick(state), { mode, now: Date.now(), inbox: INBOX });
  }, [module, opened, mode, state]);

  const reset = () => {
    setStage("idle");
    setFile(null);
    setPassword("");
    setOpened(null);
    setMode("merge");
    setTyped("");
    if (input.current) input.current.value = "";
  };

  const unlock = async (picked: Picked, secret?: string) => {
    setStage("working");
    setStep(secret ? "Decrypting and checking the backup" : "Checking the backup");
    setError(null);
    try {
      const backup = await loadBackupModule();
      setModule(backup);
      if (!secret && backup.isEncryptedBackup(picked.bytes)) {
        setStage("password");
        return;
      }
      await nextFrame();
      setOpened(backup.openBackup(picked.bytes, secret));
      setStage("preview");
    } catch (reason) {
      log("warn", "web.backup.open.failed", { error: message(reason) });
      setError(`${message(reason)} Nothing was changed.`);
      setStage(secret ? "password" : "idle");
    }
  };

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    if (!chosen) return;
    reset();
    setResult(null);
    setStage("working");
    setStep("Reading the file");
    const picked = {
      name: chosen.name,
      size: chosen.size,
      bytes: new Uint8Array(await chosen.arrayBuffer()),
    };
    setFile(picked);
    await unlock(picked);
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (file && password) await unlock(file, password);
  };

  const apply = async (event: FormEvent) => {
    event.preventDefault();
    if (!plan || (mode === "replace" && typed !== CONFIRM_WORD)) return;
    setStage("working");
    setStep("Importing");
    setError(null);
    try {
      await nextFrame();
      const files = (opened?.attachments ?? []).map((file) => ({
        id: file.id,
        bytes: file.bytes.slice().buffer as ArrayBuffer,
      }));
      await workspace.importBackup(plan.change, files);
      setResult(summary(plan));
      reset();
      setStage("done");
    } catch (reason) {
      log("warn", "web.backup.import.failed", { error: message(reason) });
      setError(`Could not import: ${message(reason)} Nothing was changed.`);
      setStage("preview");
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <PrefGroup
        title="Import backup"
        note="It is checked completely before anything changes, and imported in one step that you can undo."
      >
        <label className="pref-row" htmlFor={`${id}-file`}>
          <span className="pref-icon">
            <LuUpload aria-hidden size={24} />
          </span>
          <span className="pref-text">
            <span className="pref-label">Choose backup file</span>
            <span className="pref-summary">
              {file ? (
                `${file.name} (${formatSize(file.size)})`
              ) : (
                <>
                  <code>.zip</code>, or <code>.zip.age</code> when encrypted
                </>
              )}
            </span>
          </span>
          <input
            ref={input}
            id={`${id}-file`}
            type="file"
            accept=".zip,.age,application/zip"
            className="sr-only"
            onChange={choose}
          />
        </label>

        {stage === "working" && (
          <PrefBlock>
            <div role="status" className="space-y-2">
              <p className="text-sm text-muted">{step}...</p>
              <progress className="w-full" aria-label={step} />
            </div>
          </PrefBlock>
        )}

        {stage === "password" && (
          <PrefBlock>
            <form className="space-y-3" onSubmit={submitPassword}>
              <label className="field-label" htmlFor={`${id}-password`}>
                This backup is encrypted. Password
              </label>
              <input
                id={`${id}-password`}
                type="password"
                autoComplete="current-password"
                className="text-field"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                // biome-ignore lint/a11y/noAutofocus: the field appears because the user picked an encrypted file
                autoFocus
              />
              <div className="pref-actions">
                <button type="submit" className="primary-button" disabled={!password}>
                  Open
                </button>
              </div>
            </form>
          </PrefBlock>
        )}
      </PrefGroup>

      {error && (
        <p role="alert" className="px-4 text-sm text-overdue">
          {error}
        </p>
      )}

      {stage === "preview" && opened && plan && (
        <ImportPreview
          opened={opened}
          plan={plan}
          mode={mode}
          typed={typed}
          onMode={setMode}
          onTyped={setTyped}
          onApply={apply}
          onCancel={reset}
        />
      )}

      {stage === "done" && result && (
        <p role="status" className="px-4 text-sm text-today">
          Backup imported. {result}
        </p>
      )}
    </div>
  );
}

type ImportPreviewProps = {
  opened: OpenedBackup;
  plan: Plan;
  mode: Mode;
  typed: string;
  onMode: (mode: Mode) => void;
  onTyped: (value: string) => void;
  onApply: (event: FormEvent) => void;
  onCancel: () => void;
};

/** What the backup holds, what importing it would do, and the choice of merge or replace. */
function ImportPreview({
  opened,
  plan,
  mode,
  typed,
  onMode,
  onTyped,
  onApply,
  onCancel,
}: ImportPreviewProps) {
  const id = useId();
  const created = new Date(opened.manifest.createdAt);
  const names = collectionOrder(
    Object.keys(opened.manifest.counts).filter((name) => name in opened.data)
  );

  return (
    <form className="flex flex-col gap-3" onSubmit={onApply}>
      <PrefGroup
        title="Preview"
        note="Imported data goes to this device. Choosing a sync account to import into comes with sync."
      >
        <PrefItem
          icon={<LuFileArchive aria-hidden size={24} />}
          title={`Backup from ${created.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`}
          summary={`Taskies ${opened.manifest.app}, format version ${opened.manifest.version}${opened.manifest.projects ? ", selected projects only" : ""}`}
        />
        {names.map((name) => {
          const tally = plan.report.collections[name];
          return (
            <PrefItem
              key={name}
              icon={<span />}
              title={collectionName(name)}
              summary={changes(tally)}
              end={<Count value={opened.manifest.counts[name] ?? 0} />}
            />
          );
        })}
        <PrefItem
          icon={<span />}
          title="Attachments"
          summary={opened.manifest.attachments.length ? "Not restored yet" : undefined}
          end={<Count value={opened.manifest.attachments.length} />}
        />
        {plan.report.warnings.length > 0 && (
          <PrefBlock>
            <p className="text-sm font-semibold">The backup needed some repairs:</p>
            <ul className="list-disc space-y-0.5 pl-5 text-sm">
              {plan.report.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </PrefBlock>
        )}
      </PrefGroup>

      <PrefGroup title="How to import">
        <PrefOption
          name={`${id}-mode`}
          title="Merge"
          summary="Keep your data and add the backup's. When something is in both, the more recently changed version wins."
          checked={mode === "merge"}
          onChange={() => onMode("merge")}
        />
        <PrefOption
          name={`${id}-mode`}
          title="Replace everything"
          summary="Delete all data on this device and use the backup instead."
          checked={mode === "replace"}
          onChange={() => onMode("replace")}
        />
        {mode === "replace" && (
          <PrefBlock>
            <p className="flex gap-2 text-sm">
              <LuTriangleAlert aria-hidden size={18} className="mt-0.5 shrink-0 text-overdue" />
              <span>
                This deletes everything that is not in the backup:{" "}
                {plan.report.collections.tasks?.removed ?? 0} tasks and{" "}
                {plan.report.collections.projects?.removed ?? 0} projects. You can undo it right
                after importing.
              </span>
            </p>
            <div>
              <label className="field-label" htmlFor={`${id}-confirm`}>
                Type {CONFIRM_WORD} to confirm
              </label>
              <input
                id={`${id}-confirm`}
                className="text-field"
                autoComplete="off"
                value={typed}
                onChange={(event) => onTyped(event.target.value)}
              />
            </div>
          </PrefBlock>
        )}
      </PrefGroup>

      <div className="pref-actions">
        <button type="button" className="pref-text-button justify-center" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="pref-button sm:self-auto"
          disabled={mode === "replace" && typed !== CONFIRM_WORD}
        >
          {mode === "replace" ? "Replace everything" : "Import"}
        </button>
      </div>
    </form>
  );
}

/** What importing does to one kind of record: "3 added, 1 skipped", or "No changes". */
function changes(tally: Tally | undefined): string {
  const parts = [
    tally?.added && `${tally.added} added`,
    tally?.updated && `${tally.updated} updated`,
    tally?.skipped && `${tally.skipped} skipped`,
    tally?.removed && `${tally.removed} removed`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "No changes";
}

/** How many records of a kind the backup holds. */
function Count({ value }: { value: number }) {
  return (
    <span className="shrink-0 text-sm text-muted tabular-nums">
      {value} <span className="sr-only">in backup</span>
    </span>
  );
}
