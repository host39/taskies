import type { TaskDraft } from "@web/components/TaskDetail/draft";

export function DraftNotice({ draft, id }: { draft: TaskDraft; id?: string }) {
  if (draft.conflicted) {
    return (
      <div role="status" className="space-y-2 text-sm text-muted">
        <p>This field changed elsewhere. Choose which version to keep.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="outline-button" onClick={draft.apply}>
            Save My Edit
          </button>
          <button type="button" className="outline-button" onClick={draft.discard}>
            Use Latest Value
          </button>
        </div>
      </div>
    );
  }
  return draft.error ? (
    <p id={id} role="status" className="text-sm text-overdue">
      {draft.error}
    </p>
  ) : null;
}
