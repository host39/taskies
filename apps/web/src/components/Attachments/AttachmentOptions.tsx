import { attachmentName, canOpenExternally } from "@web/components/Attachments/preview";

type AttachmentOptionsProps = {
  name: string;
  type: string;
  native: boolean;
  failed: boolean;
  error?: string;
  opening: boolean;
  onOpen: () => void;
  onSave: () => void;
};

/** A file that needs an explicit choice after preview is unavailable or fails. */
export function AttachmentOptions({
  name,
  type,
  native,
  failed,
  error,
  opening,
  onOpen,
  onSave,
}: AttachmentOptionsProps) {
  const title = failed ? "Preview Unavailable" : "Attachment Details";
  const canOpen = native && canOpenExternally(name, type);
  return (
    <section aria-label={title} className="space-y-3 px-5 py-5">
      <h4 className="text-sm font-semibold">{title}</h4>
      <dl className="space-y-1 text-sm">
        <div className="flex items-start gap-2">
          <dt className="shrink-0 text-muted">Name</dt>
          <dd className="break-all">{attachmentName(name)}</dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="shrink-0 text-muted">File Type</dt>
          <dd className="break-all">{type || "Unknown"}</dd>
        </div>
      </dl>
      {failed && <p className="text-sm text-muted">Taskies couldn’t preview this file.</p>}
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        {canOpen && (
          <button type="button" className="secondary-button" disabled={opening} onClick={onOpen}>
            {opening ? "Opening File…" : "Open in Another App"}
          </button>
        )}
        <button type="button" className="primary-button" disabled={opening} onClick={onSave}>
          Save File
        </button>
      </div>
    </section>
  );
}
