import type { Account } from "@taskies/wasm";
import { describe, Failure, Field } from "@web/components/Accounts/Field";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { PrefBlock, PrefButton, PrefGroup, PrefItem } from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { wipe } from "@web/sync/auth";
import type { Sync } from "@web/sync/engine";
import { STATUS_LABEL, useSync, useSyncState } from "@web/sync/hooks";
import type { PlanningField, planningView } from "@web/sync/milestones-planning";
import type { MilestonesPreview } from "@web/sync/milestones-preview";
import type { TitleSource } from "@web/sync/milestones-title";
import { projectAccounts } from "@web/sync/outbox";
import type { PeerApp } from "@web/sync/peer";
import { isJoined, roleOf } from "@web/sync/shares";
import { projectOptions } from "@web/views/projects";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { LuLink, LuLock, LuPause, LuPlay, LuRefreshCw, LuUnlink } from "react-icons/lu";

type Link = NonNullable<ReturnType<Sync["links"]["view"]>>;

export function LinkStatus({ app, status }: Pick<Link, "status"> & { app: PeerApp }) {
  return (
    <span className="inline-flex items-center gap-2">
      {status === "paused" ? (
        <LuPause aria-hidden size={12} />
      ) : (
        <span aria-hidden className="sync-dot" data-status={status} />
      )}
      {PEERS[app].name} · {status === "paused" ? "Paused" : STATUS_LABEL[status]}
    </span>
  );
}

/** The links of one Taskies account. The page and sidebar subscribe to the sync state. Reading a link never contacts its server. */
export function LinkedApps({
  account,
  title,
  signedIn,
}: {
  account: Account;
  title: string;
  signedIn: boolean;
}) {
  const sync = useSync();
  const { run } = useUi();
  const state = useSyncState();

  if (!sync) return null;
  const { id } = account;
  const { links } = sync;
  const link = links.view(id);
  const blocked = !signedIn
    ? "Sign in to Taskies to use linked apps."
    : state?.status[id]?.status === "locked"
      ? "Open Your Taskies Account to Use Linked Apps."
      : null;
  const again = link?.status === "signedOut";
  return (
    <PrefGroup title={title}>
      {blocked ? (
        <PrefItem title="Habits" icon={<LuLock aria-hidden size={24} />} summary={blocked} />
      ) : (
        <>
          {link && (
            <PrefItem
              title={<LinkStatus app="habits" status={link.status} />}
              summary={
                <>
                  <span className="block break-all">{link.server}</span>
                  <LinkWarning message={link.message} />
                </>
              }
            />
          )}

          {(!link || again) && (
            <Connect key={link?.server} account={account} app="habits" server={link?.server} />
          )}
          {link && !again && <Habits id={id} links={links} link={link} />}
        </>
      )}
      <MilestonesSettings
        account={account}
        links={links}
        blocked={blocked ?? links.milestonesUnavailable(id)}
      />
      {link && (
        <Disconnect
          localOnly={!!blocked || again || link.status === "paused"}
          onRemove={(local) => run(() => links.disconnect(id, local))}
        />
      )}
    </PrefGroup>
  );
}

function LinkWarning({ message }: { message?: string }) {
  return message ? (
    <span className="block text-overdue wrap-anywhere" role="status">
      {message}
    </span>
  ) : null;
}

function MilestonesSettings({
  account,
  links,
  blocked,
}: {
  account: Account;
  links: Sync["links"];
  blocked?: string;
}) {
  const { run } = useUi();
  const { id } = account;
  const connection = links.milestonesAccount(id);
  const state = links.milestonesStatus(id);
  const expired = state?.status === "signedOut";
  return (
    <>
      {blocked ? (
        <PrefItem title="Milestones" icon={<LuLock aria-hidden size={24} />} summary={blocked} />
      ) : (
        <>
          {state && (
            <PrefItem
              title={<LinkStatus app="milestones" status={state.status} />}
              summary={
                expired && (
                  <>
                    <span className="block break-all">{connection?.server}</span>
                    <LinkWarning message={state.message} />
                  </>
                )
              }
            />
          )}
          {expired ? (
            <Connect account={account} app="milestones" server={connection?.server} />
          ) : (
            <Milestones key={id} account={account} links={links} />
          )}
        </>
      )}
      {(blocked || expired) && connection?.linked && (
        <PrefButton
          title="Forget Milestones on This Device"
          onClick={() => void run(() => links.forgetMilestones(id))}
        />
      )}
    </>
  );
}

function Habits({ id, link, links }: { id: string; link: Link; links: Sync["links"] }) {
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  const paused = link.status === "paused";
  const disabled = busy || link.status === "syncing";
  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    await run(action);
    setBusy(false);
  };
  return (
    <>
      <PrefButton
        icon={paused ? <LuPlay aria-hidden size={24} /> : <LuPause aria-hidden size={24} />}
        title={paused ? "Resume Sync" : "Pause Sync"}
        summary={paused ? "Resume to unlink habits or disconnect both apps." : undefined}
        disabled={busy && link.status !== "syncing"}
        onClick={() => run(() => links.pause(id, !paused))}
      />
      {!paused && (
        <PrefButton
          title={link.status === "error" ? "Retry" : "Sync Habits Now"}
          icon={<LuRefreshCw aria-hidden size={24} />}
          disabled={disabled}
          onClick={() => perform(() => links.refresh(id))}
        />
      )}
      {!paused && (
        <HabitPicker
          account={id}
          habits={link.habits}
          busy={disabled}
          onSelect={(habit, project) => perform(() => links.select(id, habit, project))}
        />
      )}
      {link.habits
        .filter((habit) => habit.taskId)
        .map((habit) => (
          <PrefItem
            key={habit.id}
            title={<span className="wrap-anywhere">{habit.name}</span>}
            summary="Linked Habit"
            end={
              !paused && (
                <button
                  className="pref-text-button"
                  type="button"
                  aria-label={`Unlink ${habit.name}`}
                  disabled={disabled}
                  onClick={() => perform(() => links.unlink(id, habit.id))}
                >
                  Unlink
                </button>
              )
            }
          />
        ))}
    </>
  );
}

function Disconnect({
  localOnly,
  onRemove,
}: {
  localOnly: boolean;
  onRemove: (local: boolean) => Promise<boolean>;
}) {
  const [removing, setRemoving] = useState<"disconnect" | "forget" | null>(null);
  const [busy, setBusy] = useState(false);
  const forget = removing === "forget";
  return (
    <>
      {!localOnly && (
        <PrefButton
          title="Disconnect Habits"
          icon={<LuUnlink aria-hidden size={24} />}
          tone="danger"
          disabled={busy}
          onClick={() => setRemoving("disconnect")}
        />
      )}
      <PrefButton
        title="Forget on This Device"
        summary="Stop syncing here without contacting Habits. Links may remain in both apps."
        tone="danger"
        disabled={busy}
        onClick={() => setRemoving("forget")}
      />
      <ConfirmDialog
        open={removing !== null}
        title={forget ? "Forget Habits on This Device?" : "Disconnect Habits?"}
        confirm={forget ? "Forget" : "Disconnect"}
        onCancel={() => setRemoving(null)}
        onConfirm={async () => {
          setRemoving(null);
          setBusy(true);
          await onRemove(forget);
          setBusy(false);
        }}
      >
        {forget
          ? "This device will stop syncing immediately. Pending changes may be lost and links may remain in both apps."
          : "Remove links in both apps. Your tasks will stay as plain tasks, and Habits will keep your habits and history."}
      </ConfirmDialog>
    </>
  );
}

type MilestonesLinkMethod = "link" | "createTaskies" | "createMilestones";

function Milestones({ account, links }: { account: Account; links: Sync["links"] }) {
  const { id } = account;
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ data: MilestonesPreview; scoped: boolean }>();
  const [focusedId, setFocusedId] = useState<string>();
  const { projects } = useWorkspaceState();
  const pairs = links.milestonesViews(id);
  const project = links.milestonesProjectView(id);
  const paired =
    pairs.find((pair) => pair.localId === focusedId) ??
    pairs.find((pair) => pair.warning) ??
    pairs[0];
  const connection = links.milestonesAccount(id);
  const showPreview = async (load: () => Promise<MilestonesPreview>, scoped: boolean) => {
    setPreview(undefined);
    setPreview({ data: await load(), scoped });
  };
  const choose = () => showPreview(() => links.previewMilestones(id), false);
  return (
    <>
      {project && (
        <MilestonesProjectConnection
          id={id}
          links={links}
          project={project}
          localTitle={projects.find(({ id }) => id === project.localProjectId)?.name}
          review={() => showPreview(() => links.previewMilestonesProject(id), true)}
          clear={() => setPreview(undefined)}
        />
      )}
      {pairs.length > 1 && (
        <PrefBlock>
          <MilestonesTaskChoice
            label="Linked Task"
            options={pairs.map((pair) => ({
              id: pair.localId,
              title: [pair.title ?? "Milestones Task Link", pair.warning && "Needs Attention"]
                .filter(Boolean)
                .join(" · "),
            }))}
            value={paired.localId}
            select={setFocusedId}
          />
        </PrefBlock>
      )}
      {paired && (
        <MilestonesConnection key={paired.localId} id={id} links={links} pairing={paired} />
      )}
      {connection && !connection.linked && (
        <PrefItem
          title="Signed In to Milestones"
          summary={<span className="break-all">{connection.server}</span>}
        />
      )}
      {connection && (
        <PrefButton
          title={paired ? "Link Another Task" : "Choose What to Link"}
          icon={<LuLink aria-hidden size={24} />}
          summary="See the projects and tasks available in Milestones."
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await run(choose);
            setBusy(false);
          }}
        />
      )}
      {(!connection || connection.linked) && (
        <Connect
          account={account}
          app="milestones"
          server={connection?.server}
          onConnected={connection ? undefined : choose}
        />
      )}
      {connection && !connection.linked && (
        <PrefButton
          title="Sign Out of Milestones"
          icon={<LuUnlink aria-hidden size={24} />}
          onClick={async () => {
            setPreview(undefined);
            await links.leaveMilestones(id);
          }}
        />
      )}
      {preview && (
        <MilestonesPreviewPicker
          id={id}
          links={links}
          preview={preview.data}
          project={project}
          scope={preview.scoped ? project : undefined}
          saved={(addedId) => {
            if (addedId) setFocusedId(addedId);
            setPreview(undefined);
          }}
        />
      )}
    </>
  );
}

type MilestonesProject = ReturnType<Sync["links"]["milestonesProjectView"]>;

function MilestonesPreviewPicker({
  id,
  links,
  preview,
  project,
  scope,
  saved,
}: {
  id: string;
  links: Sync["links"];
  preview: MilestonesPreview;
  project: MilestonesProject;
  scope: MilestonesProject;
  saved: (addedId?: string) => void;
}) {
  const { projects, tasks } = useWorkspaceState();
  const [localId, setLocalId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [method, setMethod] = useState<MilestonesLinkMethod>();
  const [remoteProjectId, setRemoteProjectId] = useState("");
  const [remoteId, setRemoteId] = useState("");
  const { accounts } = useSyncState();
  const accountByProject = projectAccounts(projects);
  const pairs = links.milestonesViews(id);
  const localPairs = new Set(pairs.map((pair) => pair.localId));
  const remotePairs = new Set(pairs.map((pair) => pair.remoteId));
  const available = tasks.filter(
    (task) =>
      accountByProject.get(task.projectId) === id &&
      !localPairs.has(task.id) &&
      (!scope || scope.localProjectId === task.projectId)
  );
  const remoteTasks = preview.selectable.filter((task) => !remotePairs.has(task.id));
  const targets = projectOptions(
    projects.filter(
      (project) => accountByProject.get(project.id) === id && !isJoined(roleOf(accounts, project))
    )
  );
  const options = milestonesLinkMethods({
    taskiesTask: available.length > 0,
    taskiesProject: targets.length > 0,
    milestonesTask: remoteTasks.length > 0,
    milestonesProject: preview.createsTasks === true && !!preview.projectChoices.length,
  });
  const selectedMethod = options.find((option) => option.id === method)?.id ?? options[0]?.id;
  const selection = selectedMilestonesLink(selectedMethod, {
    localId,
    remoteId,
    projectId: scope?.localProjectId ?? projectId,
    remoteProjectId: scope?.remoteProjectId ?? remoteProjectId,
  });
  return (
    <>
      <PrefItem
        title={scope ? "Available in the Paired Milestones Project" : "Available in Milestones"}
        summary={
          <span role="status">
            {preview.projects} projects, {preview.tasks} tasks, {preview.labels} labels
          </span>
        }
      />
      {preview.projectPreviews && !project && (
        <MilestonesProjectPicker
          id={id}
          links={links}
          preview={preview}
          targets={targets.map(({ id, name }) => ({ id, title: name }))}
          saved={() => saved()}
        />
      )}
      {selectedMethod && (
        <PrefBlock>
          {options.length > 1 && (
            <MilestonesTaskChoice
              label="Link Method"
              options={options}
              value={selectedMethod}
              select={(value) => setMethod(options.find((option) => option.id === value)?.id)}
            />
          )}
          {selectedMethod === "createTaskies" ? (
            <MilestonesTaskChoice
              label="Taskies Project"
              options={targets.map(({ id, name }) => ({ id, title: name }))}
              value={scope?.localProjectId ?? projectId}
              select={setProjectId}
              disabled={!!scope}
              placeholder="Choose a Project"
            />
          ) : (
            <MilestonesTaskChoice
              label="Taskies Task"
              options={available}
              value={localId}
              select={setLocalId}
            />
          )}
          {selectedMethod === "createMilestones" ? (
            <MilestonesTaskChoice
              label="Milestones Project"
              options={preview.projectChoices}
              value={scope?.remoteProjectId ?? remoteProjectId}
              select={setRemoteProjectId}
              disabled={!!scope}
              placeholder="Choose a Project"
            />
          ) : (
            <MilestonesTaskChoice
              label="Milestones Task"
              options={remoteTasks}
              value={remoteId}
              select={setRemoteId}
            />
          )}
        </PrefBlock>
      )}
      {selection && selectedMethod && (
        <LinkAction
          {...linkCopy(selectedMethod, !!scope)}
          perform={async () => {
            try {
              await links.pairMilestones(id, { ...selection, admitToProject: !!scope });
            } finally {
              const added = links.milestonesViews(id).find((pair) => !localPairs.has(pair.localId));
              if (added) {
                saved(added.localId);
              }
            }
          }}
        />
      )}
    </>
  );
}

function MilestonesProjectPicker({
  id,
  links,
  preview,
  targets,
  saved,
}: {
  id: string;
  links: Sync["links"];
  preview: MilestonesPreview;
  targets: { id: string; title: string }[];
  saved: () => void;
}) {
  const [localProjectId, setLocal] = useState("");
  const [remoteProjectId, setRemote] = useState("");
  if (!targets.length || !preview.projectChoices.length) return null;
  return (
    <PrefBlock>
      <MilestonesTaskChoice
        label="Taskies Project to Pair"
        options={targets}
        value={localProjectId}
        select={setLocal}
        placeholder="Choose a Project"
      />
      <MilestonesTaskChoice
        label="Milestones Project to Pair"
        options={preview.projectChoices}
        value={remoteProjectId}
        select={setRemote}
        placeholder="Choose a Project"
      />
      {localProjectId && remoteProjectId && (
        <LinkAction
          title="Pair Selected Projects"
          summary="Choose which tasks to include after pairing."
          perform={async () => {
            await links.pairMilestonesProject(id, { localProjectId, remoteProjectId });
            saved();
          }}
        />
      )}
    </PrefBlock>
  );
}

function MilestonesProjectConnection({
  id,
  links,
  project,
  localTitle,
  review,
  clear,
}: {
  id: string;
  links: Sync["links"];
  project: NonNullable<ReturnType<Sync["links"]["milestonesProjectView"]>>;
  localTitle?: string;
  review: () => Promise<void>;
  clear: () => void;
}) {
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    await run(action);
    setBusy(false);
  };
  return (
    <PrefBlock>
      <PrefItem
        title="Paired Projects"
        summary={
          <span className="block space-y-2">
            <span className="block">
              <strong>Taskies</strong>
              <span className="block">{localTitle ?? "Unavailable Taskies project"}</span>
              <span className="block break-all">{project.localProjectId}</span>
            </span>
            <span className="block">
              <strong>Milestones</strong>
              <span className="block">{project.remoteTitle}</span>
              <span className="block break-all">
                {project.server} · {project.remoteProjectId}
              </span>
            </span>
          </span>
        }
      />
      <PrefItem
        title="Last Confirmed Task Sync"
        summary={<LastMilestonesProjectSync at={project.lastTaskSyncAt} />}
      />
      <PrefButton
        title="Review Project Tasks"
        summary="Choose individual tasks or subtasks to link. New tasks stay outside the pairing until selected."
        disabled={busy}
        onClick={() => void perform(review)}
      />
      <PrefButton
        title="Remove Project Pairing"
        summary="Keep all tasks and their individual links."
        disabled={busy}
        onClick={() =>
          void perform(async () => {
            await links.removeMilestonesProject(id);
            clear();
          })
        }
      />
    </PrefBlock>
  );
}

function LastMilestonesProjectSync({ at }: { at?: number }) {
  if (at === undefined) return "No task updates confirmed on this device yet.";
  const time = new Date(at);
  return <time dateTime={time.toISOString()}>{time.toLocaleString()}</time>;
}

function milestonesLinkMethods({
  taskiesTask,
  taskiesProject,
  milestonesTask,
  milestonesProject,
}: {
  taskiesTask: boolean;
  taskiesProject: boolean;
  milestonesTask: boolean;
  milestonesProject: boolean;
}) {
  const options = [
    { id: "link", title: "Link Existing Task", available: taskiesTask && milestonesTask },
    {
      id: "createTaskies",
      title: "Create Task in Taskies",
      available: taskiesProject && milestonesTask,
    },
    {
      id: "createMilestones",
      title: "Create Task in Milestones",
      available: taskiesTask && milestonesProject,
    },
  ] satisfies { id: MilestonesLinkMethod; title: string; available: boolean }[];
  return options.filter((option) => option.available);
}

function selectedMilestonesLink(
  mode: MilestonesLinkMethod | undefined,
  selection: {
    localId: string;
    remoteId: string;
    projectId: string;
    remoteProjectId: string;
  }
) {
  const { localId, remoteId, projectId, remoteProjectId } = selection;
  if (mode === "link" && localId && remoteId) return { localId, remoteId };
  if (mode === "createTaskies" && projectId && remoteId) return { projectId, remoteId };
  if (mode === "createMilestones" && localId && remoteProjectId)
    return { localId, remoteProjectId };
}

function MilestonesTaskChoice({
  label,
  options,
  value,
  select,
  placeholder = "Choose a Task",
  disabled = false,
}: {
  label: string;
  options: { id: string; title: string }[];
  value: string;
  select: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <Field id={id} label={label}>
      <select
        id={id}
        className="text-field"
        value={value}
        disabled={disabled}
        onChange={(event) => select(event.target.value)}
      >
        <option value="" disabled>
          {placeholder}
        </option>
        {options.map((task) => (
          <option key={task.id} value={task.id}>
            {task.title}
          </option>
        ))}
      </select>
    </Field>
  );
}

function MilestonesConnection({
  id,
  links,
  pairing,
}: {
  id: string;
  links: Sync["links"];
  pairing: NonNullable<ReturnType<Sync["links"]["milestonesView"]>>;
}) {
  const { localId } = pairing;
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    await run(action);
    setBusy(false);
  };
  return (
    <>
      <PrefItem
        title={pairing.detail?.title ?? pairing.title ?? "Milestones Task Link"}
        summary={
          <>
            <span className="block break-all">{pairing.server}</span>
            <LinkWarning message={pairing.warning} />
            {pairing.detail?.notes && (
              <span className="block whitespace-pre-wrap">{pairing.detail.notes}</span>
            )}
          </>
        }
      />
      <PrefButton
        title={pairing.pending ? "Recover Milestones Link" : "Refresh Task Details"}
        disabled={busy}
        onClick={() => void perform(() => links.refreshMilestones(id, { localId: localId }))}
      />
      {pairing.canSyncTitle && (
        <PrefButton
          title="Sync Title"
          summary="Sync the title of the selected task."
          disabled={busy}
          onClick={() => void perform(() => links.syncMilestonesTitle(id, { localId: localId }))}
        />
      )}
      {pairing.canSyncTitle && pairing.titleChoice && (
        <>
          <PrefButton
            title="Keep Taskies Title"
            disabled={busy}
            onClick={() =>
              void perform(() =>
                links.syncMilestonesTitle(id, { source: "taskies", localId: localId })
              )
            }
          />
          <PrefButton
            title="Keep Milestones Title"
            disabled={busy}
            onClick={() =>
              void perform(() =>
                links.syncMilestonesTitle(id, { source: "milestones", localId: localId })
              )
            }
          />
        </>
      )}
      {pairing.canSyncTitle && pairing.notes && (
        <MilestonesNotesControl
          notes={pairing.notes}
          disabled={busy}
          syncNotes={(source) =>
            void perform(() => links.syncMilestonesNotes(id, { source: source, localId: localId }))
          }
        />
      )}
      {pairing.canSyncTitle && pairing.planning && (
        <>
          <MilestonesPlanningControl
            field="schedule"
            state={pairing.planning.schedule}
            disabled={busy}
            syncField={(source) =>
              void perform(() =>
                links.syncMilestonesPlanning(id, "schedule", { source: source, localId: localId })
              )
            }
          />
          <MilestonesPlanningControl
            field="priority"
            state={pairing.planning.priority}
            disabled={busy}
            syncField={(source) =>
              void perform(() =>
                links.syncMilestonesPlanning(id, "priority", { source: source, localId: localId })
              )
            }
          />
        </>
      )}
      {pairing.canSyncCompletion && (
        <PrefButton
          title="Sync Completion"
          summary="Sync completion or reopening for the selected task."
          disabled={busy}
          onClick={() => void perform(() => links.syncMilestonesCompletion(id, undefined, localId))}
        />
      )}
      {pairing.canSyncCompletion && pairing.completionChoice && (
        <>
          <PrefButton
            title="Use Taskies Completion"
            disabled={busy}
            onClick={() =>
              void perform(() => links.syncMilestonesCompletion(id, "taskies", localId))
            }
          />
          <PrefButton
            title="Use Milestones Completion"
            disabled={busy}
            onClick={() =>
              void perform(() => links.syncMilestonesCompletion(id, "milestones", localId))
            }
          />
        </>
      )}
      {!pairing.pending && pairing.canSyncTitle && (
        <MilestonesTimeControl
          id={id}
          links={links}
          pairing={pairing}
          disabled={busy}
          perform={perform}
        />
      )}
      <MilestonesAdmission
        id={id}
        links={links}
        pairing={pairing}
        disabled={busy}
        perform={perform}
      />
      {!pairing.pending && pairing.admitted && (
        <MilestonesLabels
          id={id}
          localId={localId}
          links={links}
          disabled={busy}
          perform={perform}
        />
      )}
      {!pairing.pending && !pairing.admitted && (
        <PrefButton
          title={pairing.deletionEnabled ? "Review Deletion Sync" : "Enable Deletion Sync"}
          summary={
            pairing.deletionWarning ??
            "Sync deletion of a linked leaf task if the other app’s reviewed revision is unchanged."
          }
          disabled={busy}
          onClick={() => void perform(() => links.reviewMilestonesDeletion(id, localId))}
        />
      )}
      {pairing.deletionEnabled && (
        <PrefButton
          title="Turn Off Deletion Sync"
          disabled={busy}
          onClick={() => void perform(() => links.disableMilestonesDeletion(id, localId))}
        />
      )}
      <PrefButton
        title="Unlink This Task"
        summary="Remove the link in both apps."
        disabled={busy}
        onClick={() =>
          void perform(() => links.refreshMilestones(id, { remove: true, localId: localId }))
        }
      />
      <PrefButton
        title="Forget This Link on This Device"
        summary="Remove the local connection. The Milestones reference may remain."
        disabled={busy}
        onClick={() => void perform(() => links.forgetMilestones(id, localId))}
      />
    </>
  );
}

function MilestonesLabels({
  id,
  localId,
  links,
  disabled,
  perform,
}: {
  id: string;
  localId: string;
  links: Sync["links"];
  disabled: boolean;
  perform: (action: () => Promise<void>) => Promise<void>;
}) {
  const [choices, setChoices] =
    useState<Awaited<ReturnType<Sync["links"]["milestonesLabelChoices"]>>>();
  const [local, setLocal] = useState("");
  const [remote, setRemote] = useState("");
  const load = async () => setChoices(await links.milestonesLabelChoices(id, localId));
  const taskies = choices?.taskies.find(({ id }) => id === local);
  const milestones = choices?.milestones.find(({ id }) => id === remote);
  const update = (action: "pair" | "add") =>
    void perform(async () => {
      await links.editMilestonesLabel(id, localId, local, remote, action);
      await load();
    });
  const describe = (options: { id: string; name: string }[]) =>
    options.map(({ id, name }) => ({
      id,
      title: options.some((option) => option.name === name && option.id !== id)
        ? `${name} (${id})`
        : name,
    }));
  return (
    <>
      <PrefButton
        title={choices ? "Reload Label Choices" : "Review Task Labels"}
        disabled={disabled}
        onClick={() => void perform(load)}
      />
      {choices && (
        <>
          {choices.taskies.length ? (
            <MilestonesTaskChoice
              label="Assigned Taskies Label"
              options={describe(choices.taskies)}
              value={taskies ? local : ""}
              select={setLocal}
              placeholder="Choose a Label"
              disabled={disabled}
            />
          ) : (
            <PrefItem title="No Taskies Labels Assigned" />
          )}
          {choices.milestones.length ? (
            <MilestonesTaskChoice
              label="Milestones Label"
              options={describe(choices.milestones)}
              value={milestones ? remote : ""}
              select={setRemote}
              placeholder="Choose a Label"
              disabled={disabled}
            />
          ) : (
            <PrefItem title="No Milestones Labels Available" />
          )}
          {taskies && milestones && (
            <MilestonesLabelAction
              taskies={taskies}
              milestones={milestones}
              disabled={disabled}
              update={update}
            />
          )}
        </>
      )}
    </>
  );
}

function MilestonesLabelAction({
  taskies,
  milestones,
  disabled,
  update,
}: {
  taskies: { id: string; linkedId?: string };
  milestones: { id: string; linkedId?: string; assigned: boolean };
  disabled: boolean;
  update: (action: "pair" | "add") => void;
}) {
  if (
    (taskies.linkedId && taskies.linkedId !== milestones.id) ||
    (milestones.linkedId && milestones.linkedId !== taskies.id)
  )
    return <PrefItem title="A Selected Label Has a Different Link" />;
  if (taskies.linkedId && milestones.linkedId) {
    if (milestones.assigned) return <PrefItem title="Label Already Assigned in Milestones" />;
    return (
      <PrefButton
        title="Add Label in Milestones"
        disabled={disabled}
        onClick={() => update("add")}
      />
    );
  }
  return (
    <PrefButton
      title={
        taskies.linkedId || milestones.linkedId
          ? "Finish Pairing Selected Labels"
          : "Pair These Labels"
      }
      summary="Save a link between the two selected labels. This step leaves assignments unchanged."
      disabled={disabled}
      onClick={() => update("pair")}
    />
  );
}

function MilestonesNotesControl({
  notes,
  disabled,
  syncNotes,
}: {
  notes: NonNullable<NonNullable<ReturnType<Sync["links"]["milestonesView"]>>["notes"]>;
  disabled: boolean;
  syncNotes: (source?: "taskies" | "milestones") => void;
}) {
  if (notes.unsupported) return <PrefItem title="Notes Stay Local" summary={notes.unsupported} />;
  return (
    <>
      <PrefButton title="Sync Notes" disabled={disabled} onClick={() => syncNotes()} />
      {notes.choice && (
        <>
          <PrefButton
            title="Keep Taskies Notes"
            disabled={disabled}
            onClick={() => syncNotes("taskies")}
          />
          <PrefButton
            title="Keep Milestones Notes"
            disabled={disabled}
            onClick={() => syncNotes("milestones")}
          />
        </>
      )}
    </>
  );
}

function MilestonesTimeControl({
  id,
  links,
  pairing,
  disabled,
  perform,
}: {
  id: string;
  links: Sync["links"];
  pairing: NonNullable<ReturnType<Sync["links"]["milestonesView"]>>;
  disabled: boolean;
  perform: (action: () => Promise<void>) => Promise<void>;
}) {
  const { localId, timeEnabled, timeWarning } = pairing;
  return (
    <>
      <PrefButton
        title={timeEnabled ? "Sync Time Entries Now" : "Enable Time Sync"}
        summary={timeWarning ?? "Share this task’s time entries and their notes with Milestones."}
        disabled={disabled}
        onClick={() => void perform(() => links.syncMilestonesTime(id, localId))}
      />
      {timeEnabled && (
        <PrefButton
          title="Stop Time Sync"
          summary="Milestones keeps its latest imported entries until you unlink the task."
          disabled={disabled}
          onClick={() => void perform(() => links.stopMilestonesTime(id, localId))}
        />
      )}
    </>
  );
}

function MilestonesAdmission({
  id,
  links,
  pairing,
  disabled,
  perform,
}: {
  id: string;
  links: Sync["links"];
  pairing: NonNullable<ReturnType<Sync["links"]["milestonesView"]>>;
  disabled: boolean;
  perform: (action: () => Promise<void>) => Promise<void>;
}) {
  if (pairing.pending || (!pairing.admitted && !pairing.canAdmit)) return null;
  return (
    <PrefButton
      title={pairing.admitted ? "Keep as Standalone Link" : "Include in Paired Projects"}
      summary={
        pairing.admitted
          ? "Remove this task from the project pairing and keep both tasks linked."
          : "Require both tasks to stay in the paired projects. This turns off deletion sync for this link."
      }
      disabled={disabled}
      onClick={() =>
        void perform(() =>
          links.setMilestonesProjectAdmission(id, pairing.localId, !pairing.admitted)
        )
      }
    />
  );
}

function MilestonesPlanningControl({
  field,
  state,
  disabled,
  syncField,
}: {
  field: PlanningField;
  state: ReturnType<typeof planningView>;
  disabled: boolean;
  syncField: (source?: TitleSource) => void;
}) {
  const name = field === "schedule" ? "Dates" : "Priority";
  return (
    <>
      <PrefButton
        title={`Sync ${name}`}
        summary={state.unsupported}
        disabled={disabled || !!state.unsupported}
        onClick={() => syncField()}
      />
      {state.choice && (
        <>
          <PrefButton
            title={`Use Taskies ${name}`}
            disabled={disabled}
            onClick={() => syncField("taskies")}
          />
          <PrefButton
            title={`Use Milestones ${name}`}
            disabled={disabled}
            onClick={() => syncField("milestones")}
          />
        </>
      )}
    </>
  );
}

function linkCopy(method: MilestonesLinkMethod, admitted: boolean) {
  if (method === "link")
    return {
      title: "Link Selected Tasks",
      summary: admitted
        ? "Add this reciprocal task link to the project pairing."
        : "Link the two tasks in both apps.",
    };
  return {
    title: "Create and Link Task",
    summary: `Create a standalone task in the selected ${
      method === "createTaskies" ? "Taskies" : "Milestones"
    } project.`,
  };
}

function LinkAction({
  title,
  summary,
  perform,
}: {
  title: string;
  summary: string;
  perform: () => Promise<void>;
}) {
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  return (
    <PrefButton
      title={title}
      summary={summary}
      tone="accent"
      icon={<LuLink aria-hidden size={24} />}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await run(perform);
        setBusy(false);
      }}
    />
  );
}

const PEERS = {
  habits: {
    name: "Habits",
    summary: "Show selected habits as recurring tasks and sync completions both ways.",
  },
  milestones: {
    name: "Milestones",
    summary: "Link tasks with Milestones and keep them in step.",
  },
} as const;

/**
 * Signs in to a Habits or Milestones server for this account: asks for its address (unless
 * `server` is linked already), checks that it takes links, then offers the sign-in methods it
 * reports, like a Taskies account.
 */
function Connect({
  account,
  app,
  server,
  onConnected,
}: {
  account: Account;
  app: PeerApp;
  server?: string;
  onConnected?: () => Promise<void>;
}) {
  const sync = useSync();
  const { run } = useUi();
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | null>(null);
  const id = useId();
  const { name, summary } = PEERS[app];
  if (!open)
    return (
      <PrefButton
        title={server ? `Sign In to ${name} Again` : `Connect ${name}`}
        tone="accent"
        icon={<LuLink aria-hidden size={24} />}
        summary={server ? `Use the same ${name} account.` : summary}
        onClick={() => setOpen(true)}
      />
    );
  const close = () => {
    setOpen(false);
    setFound(undefined);
    setError(null);
  };
  const url = server ?? found;
  if (url)
    return (
      <PrefBlock>
        <TaskiesSignIn
          again
          app={name}
          url={url}
          home={account.url}
          intent={{ kind: "link", account: account.id, app }}
          onCancel={close}
          onToken={async (token, keys) => {
            if (keys) wipe(keys);
            await sync?.links.connect(account.id, app, url, token);
            close();
            if (onConnected) await run(onConnected);
          }}
        />
      </PrefBlock>
    );
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const address = String(new FormData(event.currentTarget).get("server"));
    setBusy(true);
    setError(null);
    try {
      setFound(await sync?.links.reach(account.id, app, address));
    } catch (reason) {
      setError({ message: describe(reason) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <PrefBlock>
      <form className="space-y-3" onSubmit={submit}>
        <p className="text-sm text-muted">
          Enter the API address of a {name} server with Taskies links enabled. This connection
          applies only to this device.
        </p>
        <Field id={id} label={`${name} Server URL`}>
          <input
            className="text-field"
            id={id}
            name="server"
            type="url"
            required
            autoComplete="off"
          />
        </Field>
        <Failure error={error} />
        <div className="pref-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className="primary-button" disabled={busy} type="submit">
            {busy ? "Connecting…" : "Continue"}
          </button>
        </div>
      </form>
    </PrefBlock>
  );
}

function HabitPicker({
  account,
  habits,
  busy,
  onSelect,
}: {
  account: string;
  habits: Link["habits"];
  busy: boolean;
  onSelect: (habit: string, project: string) => void;
}) {
  const id = useId();
  const { projects } = useWorkspaceState();
  const { accounts } = useSyncState();
  const available = habits.filter((habit) => !habit.taskId);
  if (!available.length)
    return !habits.length && !busy ? (
      <PrefItem title="No Habits" summary="Create a habit in Habits, then sync again." />
    ) : null;
  const owners = projectAccounts(projects);
  const targets = projectOptions(
    projects.filter(
      (project) => owners.get(project.id) === account && !isJoined(roleOf(accounts, project))
    )
  );
  if (!targets.length)
    return (
      <PrefItem title="No Projects" summary="Create a project in this account to link a habit." />
    );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onSelect(String(data.get("habit")), String(data.get("project")));
  };
  return (
    <PrefBlock>
      <form onSubmit={submit} className="space-y-3">
        <Field id={id} label="Habit">
          <select id={id} className="text-field" name="habit" required defaultValue="">
            <option value="">Choose a Habit</option>
            {available.map((habit) => (
              <option key={habit.id} value={habit.id}>
                {habit.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id={`${id}-project`} label="Taskies Project">
          <select
            id={`${id}-project`}
            className="text-field"
            name="project"
            required
            defaultValue=""
          >
            <option value="">Choose a Project</option>
            {targets.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </Field>
        <div className="pref-actions">
          <button type="submit" className="primary-button" disabled={busy}>
            Link Habit
          </button>
        </div>
      </form>
    </PrefBlock>
  );
}
