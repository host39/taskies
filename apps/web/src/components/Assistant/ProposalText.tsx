import type { FieldChange, RecordChange } from "@web/assistant/preview";
import type { Proposal } from "@web/assistant/tools";
import type { Kind } from "@web/store/types";

const ACTIONS = { add: "Add", change: "Change", delete: "Delete" };

const KIND_NAMES: Record<Kind, string> = {
  projects: "project",
  sections: "section",
  labels: "label",
  tasks: "task",
  filters: "filter",
  views: "view",
  settings: "settings",
  timeEntries: "time entry",
  attachments: "file",
};

/** What the helper wants to change, for the confirm dialog. */
export function ProposalText({ proposal }: { proposal: Proposal }) {
  const { tool, destinations, records } = proposal;
  return (
    <div className="space-y-2">
      {destinations.map((target) => (
        <p key={target} className="font-semibold">
          <bdi>{target}</bdi>
        </p>
      ))}
      <p>
        {records.length === 1 ? "1 record changes" : `${records.length} records change`} (
        <span className="font-mono">{tool}</span>).
      </p>
      <ul
        aria-label="Changes"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: WebKit needs it to scroll the list from the keyboard
        tabIndex={0}
        className="relative max-h-[45dvh] space-y-3 overflow-y-auto rounded-lg border border-line p-3"
      >
        {records.map((record) => (
          <RecordText
            key={`${record.kind}:${record.id}`}
            record={record}
            placed={destinations.length > 1}
          />
        ))}
      </ul>
      {records.some(({ action }) => action === "delete") && (
        <p className="font-semibold text-overdue">This deletes data.</p>
      )}
      <p>You can undo this.</p>
    </div>
  );
}

function RecordText({ record, placed }: { record: RecordChange; placed: boolean }) {
  const { action, kind, name, place, fields } = record;
  return (
    <li className="wrap-anywhere">
      <p className={`font-semibold ${action === "delete" ? "text-overdue" : "text-fg"}`}>
        {ACTIONS[action]} {KIND_NAMES[kind]} <bdi>{name}</bdi>
      </p>
      {placed && (
        <p className="text-xs">
          <bdi>{place}</bdi>
        </p>
      )}
      {action === "change" && fields.length === 0 && <p>No changes</p>}
      <dl className="space-y-1">
        {fields.map((field) => (
          <FieldText key={field.name} field={field} added={action === "add"} />
        ))}
      </dl>
    </li>
  );
}

/** A longer value stands on its own lines. */
const LINE = 60;

function FieldText({ field, added }: { field: FieldChange; added: boolean }) {
  const [before, after] = excerpt(field.before, field.after);
  const long = [before, after].some((text) => text && (text.length > LINE || text.includes("\n")));
  if (long)
    return (
      <div>
        <dt>{field.name}</dt>
        {!added && <Block label="Before" text={before} />}
        <Block label={added ? undefined : "After"} text={after} />
      </div>
    );
  return (
    <div>
      <dt className="inline">{field.name}: </dt>
      <dd className="inline">
        {!added && (
          <>
            <Value text={before} /> <span aria-hidden>→</span>
            <span className="sr-only">changes to</span>{" "}
          </>
        )}
        <Value text={after} />
      </dd>
    </div>
  );
}

function Block({ label, text }: { label?: string; text?: string }) {
  return (
    <dd>
      {label && <p className="text-xs">{label}</p>}
      <p className="border-l-2 border-line ps-2">
        <Value text={text} />
      </p>
    </dd>
  );
}

function Value({ text }: { text?: string }) {
  if (text === undefined) return <span className="text-muted">None</span>;
  return <bdi className="whitespace-pre-wrap text-fg">{text}</bdi>;
}

/** Characters shown around the change in a long text. */
const CONTEXT = 80;

/** Both texts without most of the start and the end they share, so that a small change shows. */
function excerpt(before?: string, after?: string): [string | undefined, string | undefined] {
  if (!before || !after) return [before, after];
  const [old, next] = [[...before], [...after]];
  const most = Math.min(old.length, next.length);
  let start = 0;
  while (start < most && old[start] === next[start]) start++;
  let end = 0;
  while (end < most - start && old.at(-1 - end) === next.at(-1 - end)) end++;
  const [from, rest] = [Math.max(0, start - CONTEXT), Math.max(0, end - CONTEXT)];
  const cut = (text: string[]) =>
    `${from ? "…" : ""}${text.slice(from, text.length - rest).join("")}${rest ? "…" : ""}`;
  return [cut(old), cut(next)];
}
