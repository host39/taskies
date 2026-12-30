import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import type { Ui } from "@web/components/Shell/ui";
import type { DeletionPlan } from "@web/workspace/deletion";
import { useWorkspace } from "@web/workspace/hooks";
import { useCallback, useState } from "react";

const TITLES = { task: "Delete Task?", section: "Delete Section?", project: "Delete Project?" };

function consequences(plan: DeletionPlan) {
  const { change, target } = plan;
  return [
    {
      count: (change.projects?.delete?.length ?? 0) - Number(target.kind === "project"),
      label: "subproject",
    },
    {
      count: (change.sections?.delete?.length ?? 0) - Number(target.kind === "section"),
      label: "section",
    },
    {
      count: (change.tasks?.delete?.length ?? 0) - Number(target.kind === "task"),
      label: target.kind === "task" ? "subtask" : "task",
    },
    { count: change.attachments?.delete?.length ?? 0, label: "attachment" },
    { count: change.timeEntries?.delete?.length ?? 0, label: "time entry", plural: "time entries" },
  ]
    .filter(({ count }) => count > 0)
    .map(({ count, label, plural }) => `${count} ${count === 1 ? label : (plural ?? `${label}s`)}`);
}

export function useDeletion(run: Ui["run"]) {
  const workspace = useWorkspace();
  const [pending, setPending] = useState<{
    plan: DeletionPlan;
    onDeleted?: () => void;
    revised?: boolean;
  }>();
  const [saving, setSaving] = useState(false);

  const request = useCallback<Ui["deleteRecords"]>(
    (target, onDeleted) => {
      void run(async () => {
        const plan = workspace.planDeletion(target);
        if (target.kind !== "task" || consequences(plan).length) {
          setPending({ plan, onDeleted });
          return;
        }
        const revised = await workspace.deletePlan(plan);
        if (revised) setPending({ plan: revised, onDeleted, revised: true });
        else onDeleted?.();
      });
    },
    [run, workspace]
  );

  const confirm = async () => {
    if (!pending || saving) return;
    setSaving(true);
    try {
      const saved = await run(async () => {
        const revised = await workspace.deletePlan(pending.plan);
        if (revised) {
          setPending({ ...pending, plan: revised, revised: true });
          return;
        }
        setPending(undefined);
        pending.onDeleted?.();
      });
      if (!saved) setPending(undefined);
    } finally {
      setSaving(false);
    }
  };

  const items = pending ? consequences(pending.plan) : [];
  const dialog = (
    <ConfirmDialog
      open={pending !== undefined}
      title={pending ? TITLES[pending.plan.target.kind] : "Delete"}
      confirm="Delete"
      confirmDisabled={saving}
      onConfirm={() => void confirm()}
      onCancel={() => {
        if (!saving) setPending(undefined);
      }}
    >
      {pending && (
        <div className="space-y-2">
          {pending.revised && (
            <p role="status">The affected items changed. Review them before deleting.</p>
          )}
          <p>
            <strong className="text-fg wrap-anywhere">{pending.plan.name}</strong> will be deleted.
          </p>
          {items.length > 0 && (
            <ul aria-label="Also Deleted" className="list-disc ps-5">
              {items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
          <p>You can undo this right after deleting.</p>
        </div>
      )}
    </ConfirmDialog>
  );
  return { request, dialog };
}
