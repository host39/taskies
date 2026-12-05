import {
  attachmentFiles,
  download,
  formatSize,
  loadBackupModule,
  nextFrame,
} from "@web/components/Backup/backup";
import { message, useUi } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import { APP_VERSION } from "@web/version";
import { projectRows } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { LuDownload, LuTriangleAlert } from "react-icons/lu";

type Scope = "all" | "selected";
type Status = { kind: "done" | "error"; text: string };

/** "1 task", "3 tasks". */
/** Says how many attached files were not on this device and so not in the backup. */
function leftOut(missing: number): string {
  if (!missing) return "";
  if (missing === 1) {
    return " 1 attached file is not on this device and was left out; open it once to download.";
  }
  return ` ${missing} attached files are not on this device and were left out; open them once to download.`;
}

function count(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

/** Why the form cannot be sent yet, or `null`. `chosen` is -1 for "everything". */
function check(chosen: number, encrypt: boolean, password: string, repeat: string) {
  if (chosen === 0) return "Choose at least one project.";
  if (encrypt && !password) return "Enter a password, or turn off encryption.";
  if (encrypt && password !== repeat) return "The passwords do not match.";
  return null;
}

/** "Download backup": everything or chosen projects, optionally encrypted with a password. */
export function ExportBackup() {
  const workspace = useWorkspace();
  const state = useWorkspaceState();
  const { today } = useUi();
  const id = useId();
  const [scope, setScope] = useState<Scope>("all");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [attachments, setAttachments] = useState(true);
  const [encrypt, setEncrypt] = useState(false);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);

  const problem = check(scope === "selected" ? chosen.size : -1, encrypt, password, repeat);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (problem || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const backup = await loadBackupModule();
      const { files, missing } = attachments
        ? await attachmentFiles(workspace)
        : { files: [], missing: 0 };
      await nextFrame();
      const bytes = backup.exportBackup(
        workspace.snapshot(),
        {
          app: APP_VERSION,
          now: Date.now(),
          projects: scope === "selected" ? [...chosen] : null,
          attachments,
          password: encrypt ? password : null,
        },
        files
      );
      const name = backup.backupFileName(today, encrypt);
      download(bytes, name, encrypt ? "application/octet-stream" : "application/zip");
      setStatus({
        kind: "done",
        text: `Saved ${name} (${formatSize(bytes.length)}).${leftOut(missing)}`,
      });
      setPassword("");
      setRepeat("");
    } catch (error) {
      log("warn", "web.backup.export.failed", { error: message(error) });
      setStatus({ kind: "error", text: message(error) });
    } finally {
      setBusy(false);
    }
  };

  const counts = [
    count(state.projects.length, "project"),
    count(state.tasks.length, "task"),
    count(state.labels.length, "label"),
    count(state.filters.length, "filter"),
    `${state.timeEntries.length} time ${state.timeEntries.length === 1 ? "entry" : "entries"}`,
  ];

  return (
    <form className="space-y-4" onSubmit={save} aria-labelledby={`${id}-title`}>
      <div>
        <h2 id={`${id}-title`} className="section-heading">
          Download backup
        </h2>
        <p className="mt-2 text-sm text-muted">
          A ZIP file with your data as readable JSON. It is made on this device; nothing is
          uploaded. You have {counts.join(", ")}.
        </p>
      </div>

      <ScopePicker scope={scope} chosen={chosen} onScope={setScope} onChosen={setChosen} />

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={attachments}
          onChange={(event) => setAttachments(event.target.checked)}
        />
        Include attachment files
        <span className="text-xs text-muted">({count(state.attachments.length, "file")})</span>
      </label>

      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={encrypt}
            onChange={(event) => setEncrypt(event.target.checked)}
          />
          Encrypt with a password
        </label>
        {encrypt && (
          <PasswordFields
            password={password}
            repeat={repeat}
            onPassword={setPassword}
            onRepeat={setRepeat}
          />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="primary-button gap-1.5" disabled={busy || !!problem}>
          <LuDownload aria-hidden size={15} />
          {busy ? "Preparing backup..." : "Download backup"}
        </button>
        {problem && !busy && <span className="text-xs text-muted">{problem}</span>}
      </div>
      {busy && <progress className="w-full" aria-label="Preparing backup" />}
      {status && (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          className={`text-sm ${status.kind === "error" ? "text-overdue" : "text-today"}`}
        >
          {status.text}
        </p>
      )}
    </form>
  );
}

type PasswordFieldsProps = {
  password: string;
  repeat: string;
  onPassword: (value: string) => void;
  onRepeat: (value: string) => void;
};

/** The password, typed twice, with the warning that a lost password loses the backup. */
function PasswordFields({ password, repeat, onPassword, onRepeat }: PasswordFieldsProps) {
  const id = useId();
  return (
    <div className="ml-6 space-y-3">
      <div>
        <label className="field-label" htmlFor={`${id}-password`}>
          Password
        </label>
        <input
          id={`${id}-password`}
          type="password"
          autoComplete="new-password"
          className="text-field"
          value={password}
          onChange={(event) => onPassword(event.target.value)}
        />
      </div>
      <div>
        <label className="field-label" htmlFor={`${id}-repeat`}>
          Repeat password
        </label>
        <input
          id={`${id}-repeat`}
          type="password"
          autoComplete="new-password"
          className="text-field"
          value={repeat}
          onChange={(event) => onRepeat(event.target.value)}
        />
      </div>
      <p className="flex gap-2 rounded-md bg-hover p-3 text-xs text-fg">
        <LuTriangleAlert aria-hidden size={16} className="shrink-0 text-overdue" />
        If you lose this password, the backup cannot be restored. Nobody, not even Taskies, can
        recover it.
      </p>
    </div>
  );
}

type ScopePickerProps = {
  scope: Scope;
  chosen: ReadonlySet<string>;
  onScope: (scope: Scope) => void;
  onChosen: (chosen: ReadonlySet<string>) => void;
};

/** Everything, or a list of projects to tick. */
function ScopePicker({ scope, chosen, onScope, onChosen }: ScopePickerProps) {
  const { projects } = useWorkspaceState();
  const id = useId();
  const rows = [
    ...projects.filter((project) => project.inbox).map((project) => ({ project, depth: 0 })),
    ...projectRows(projects),
  ];
  const toggle = (projectId: string) => {
    const next = new Set(chosen);
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    onChosen(next);
  };

  return (
    <fieldset className="space-y-2">
      <legend className="field-label">What to include</legend>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`${id}-scope`}
          checked={scope === "all"}
          onChange={() => onScope("all")}
        />
        Everything
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`${id}-scope`}
          checked={scope === "selected"}
          onChange={() => onScope("selected")}
        />
        Selected projects
      </label>
      {scope === "selected" && (
        <ul className="ml-6 max-h-56 space-y-1 overflow-y-auto rounded-md border border-line p-2">
          {rows.map(({ project, depth }) => (
            <li key={project.id} style={{ paddingLeft: `${depth * 1.25}rem` }}>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={chosen.has(project.id)}
                  onChange={() => toggle(project.id)}
                />
                {project.name}
              </label>
            </li>
          ))}
        </ul>
      )}
      {scope === "selected" && (
        <p className="ml-6 text-xs text-muted">
          A project comes with its sub-projects, sections and tasks, and the labels those tasks use.
          Saved filters are left out.
        </p>
      )}
    </fieldset>
  );
}
