import {
  attachmentFiles,
  download,
  formatSize,
  loadBackupModule,
  nextFrame,
} from "@web/components/Backup/backup";
import {
  type Choice,
  PrefBlock,
  PrefChoice,
  PrefGroup,
  PrefItem,
  PrefSwitch,
} from "@web/components/Settings/Pref";
import { message, useUi } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import { APP_VERSION } from "@web/version";
import { projectRows } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { LuDownload, LuListChecks, LuLock, LuPaperclip, LuTriangleAlert } from "react-icons/lu";

type Scope = "all" | "selected";

const SCOPES: readonly Choice<Scope>[] = [
  { value: "all", label: "Everything" },
  { value: "selected", label: "Selected projects" },
];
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
    <form className="flex flex-col gap-3" onSubmit={save}>
      <PrefGroup
        title="Download backup"
        note={`A ZIP file with your data as readable JSON, made on this device; nothing is uploaded. You have ${counts.join(", ")}.`}
      >
        <ScopePicker scope={scope} chosen={chosen} onScope={setScope} onChosen={setChosen} />
        <PrefSwitch
          icon={<LuPaperclip aria-hidden size={24} />}
          title="Include attachment files"
          summary={count(state.attachments.length, "file")}
          checked={attachments}
          onChange={setAttachments}
        />
        <PrefSwitch
          icon={<LuLock aria-hidden size={24} />}
          title="Encrypt with a password"
          summary={
            encrypt ? "The backup opens only with the password" : "Anyone with the file can read it"
          }
          checked={encrypt}
          onChange={setEncrypt}
        />
        {encrypt && (
          <PasswordFields
            password={password}
            repeat={repeat}
            onPassword={setPassword}
            onRepeat={setRepeat}
          />
        )}
      </PrefGroup>

      <button type="submit" className="pref-button" disabled={busy || !!problem}>
        <LuDownload aria-hidden size={18} />
        {busy ? "Preparing backup..." : "Download backup"}
      </button>
      {problem && !busy && <p className="px-4 text-sm text-muted">{problem}</p>}
      {busy && <progress className="w-full" aria-label="Preparing backup" />}
      {status && (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          className={`px-4 text-sm ${status.kind === "error" ? "text-overdue" : "text-today"}`}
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
    <PrefBlock>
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
      <p className="flex gap-2 rounded-xl bg-canvas p-3 text-sm text-fg">
        <LuTriangleAlert aria-hidden size={16} className="shrink-0 text-overdue" />
        If you lose this password, the backup cannot be restored. Nobody, not even Taskies, can
        recover it.
      </p>
    </PrefBlock>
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
    <>
      <PrefChoice
        icon={<LuListChecks aria-hidden size={24} />}
        title="What to include"
        value={scope}
        choices={SCOPES}
        summary={
          scope === "all"
            ? "Everything"
            : `Selected projects: ${chosen.size ? count(chosen.size, "project") : "none yet"}`
        }
        onChange={onScope}
      />
      {scope === "selected" &&
        rows.map(({ project, depth }) => (
          <PrefSwitch
            key={project.id}
            icon={<span />}
            title={<span style={{ paddingLeft: `${depth * 1.25}rem` }}>{project.name}</span>}
            checked={chosen.has(project.id)}
            onChange={() => toggle(project.id)}
          />
        ))}
      {scope === "selected" && (
        <PrefItem
          icon={<span />}
          title={
            <span className="text-sm text-muted">
              A project comes with its sub-projects, sections and tasks, and the labels those tasks
              use. Saved filters are left out.
            </span>
          }
        />
      )}
    </>
  );
}
