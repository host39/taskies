import type { Task } from "@taskies/wasm";
import { eligibleMilestonesCompletion } from "@web/sync/milestones-completion";
import { supportsMilestonesNotes, unsupportedNotes } from "@web/sync/milestones-notes";
import type { MilestonesDetails, MilestonesPair } from "@web/sync/milestones-pairing";
import { planningView } from "@web/sync/milestones-planning";

export function notesUnsupported(taskies: string, milestones?: string) {
  if (
    !supportsMilestonesNotes(taskies) ||
    (milestones !== undefined && !supportsMilestonesNotes(milestones))
  )
    return unsupportedNotes;
}

export function warningText(warnings: MilestonesPair["warnings"]) {
  if (warnings) return [...new Set(Object.values(warnings))].join(" ");
}

export function describeMilestonesPair(
  pair: MilestonesPair,
  options: { detail?: MilestonesDetails; task?: Task; projectId?: string; paired: boolean }
) {
  const { detail, task, projectId, paired } = options;
  return {
    server: pair.server,
    localId: pair.localId,
    remoteId: pair.remoteId,
    admitted: pair.admitted === true,
    canAdmit: projectId !== undefined && task?.projectId === projectId,
    deletionEnabled: !pair.admitted && !!pair.deletion,
    timeEnabled: !!pair.time,
    warning: warningText(pair.warnings),
    timeWarning: pair.warnings?.time,
    deletionWarning: pair.warnings?.deletion,
    title: task?.title ?? detail?.title ?? pair.creation?.title ?? pair.outbound?.title,
    pending: pair.pending,
    detail,
    canSyncCompletion: !pair.pending && !!task && eligibleMilestonesCompletion(task),
    planning: task && {
      schedule: planningView("schedule", task, detail?.planning, pair.planning?.schedule),
      priority: planningView("priority", task, detail?.planning, pair.planning?.priority),
    },
    canSyncTitle: !!task && paired && !task.links?.some((link) => link.app === "habits"),
    notes: task && {
      unsupported: notesUnsupported(task.notes, detail?.notes),
      choice:
        detail &&
        task.notes !== detail.notes &&
        (!!pair.notes?.pending ||
          (pair.notes?.agreed !== task.notes && pair.notes?.agreed !== detail.notes)),
    },
    titleChoice:
      task &&
      detail &&
      task.title !== detail.title &&
      (!!pair.title?.pending ||
        (pair.title?.agreed !== task.title && pair.title?.agreed !== detail.title)),
    completionChoice:
      detail?.completedAt !== undefined &&
      task &&
      (detail.completedAt !== null) !== (task.completedAt !== null) &&
      (pair.completion?.agreed === undefined ||
        !!pair.completion.pending ||
        !!pair.completion.incoming),
  };
}
