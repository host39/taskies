import { type Attachment, attachmentMaxSize, isPreviewable, type Task } from "@taskies/wasm";
import { AttachmentPreview } from "@web/components/Attachments/AttachmentPreview";
import { readFiles, type Storage, storage } from "@web/components/Attachments/files";
import { download, formatSize } from "@web/components/Backup/backup";
import { message, useUi } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import type { Sync } from "@web/sync/engine";
import { useSync, useSyncState } from "@web/sync/hooks";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import type { Workspace } from "@web/workspace/workspace";
import { type ChangeEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { LuDownload, LuFile, LuPaperclip, LuTrash2 } from "react-icons/lu";

const NOTE: Record<Storage, string> = {
  local: "Files stay on this device.",
  server: "Files sync with this project's account.",
  device: "CalDAV has no attachments, so files stay on this device.",
};

/**
 * The files attached to a task: a list with thumbnails for images, download and delete, and a
 * button to attach more (dropping files on the task panel works too, see `useAttach`).
 */
export function AttachmentSection({
  task,
  attach,
}: {
  task: Task;
  attach: (files: File[]) => void;
}) {
  const { attachments, projects } = useWorkspaceState();
  const { accounts } = useSyncState();
  const input = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const files = attachments.filter((attachment) => attachment.taskId === task.id);
  const where = storage(task.projectId, projects, accounts);

  const picked = (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(event.target.files ?? [])];
    event.target.value = "";
    if (chosen.length) attach(chosen);
  };

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="field-label flex items-center gap-2">
        Attachments
        {files.length > 0 && <span className="font-normal text-faint">{files.length}</span>}
      </h3>
      {files.length > 0 && (
        <ul aria-labelledby={headingId} className="mb-2">
          {files.map((attachment) => (
            <AttachmentItem key={attachment.id} attachment={attachment} />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="secondary-button gap-1.5"
          onClick={() => input.current?.click()}
        >
          <LuPaperclip aria-hidden size={14} />
          Attach Files
        </button>
        <input ref={input} type="file" multiple hidden onChange={picked} />
        <span className="text-xs text-faint">
          {NOTE[where]} Drop files on this panel, up to {formatSize(attachmentMaxSize())} each.
        </span>
      </div>
    </section>
  );
}

/** Attaches files to a task, one undo step each; errors show like other failed actions. */
export function useAttach(taskId: string): (files: File[]) => void {
  const workspace = useWorkspace();
  const { run } = useUi();
  return (files) => {
    void run(async () => {
      for (const file of await readFiles(files)) {
        await workspace.addAttachment(taskId, file);
      }
    });
  };
}

/** An attachment's bytes from this device, or fetched from its account when missing. */
async function bytes(
  attachment: Attachment,
  workspace: Workspace,
  sync: Sync | null,
  cache = false
): Promise<ArrayBuffer | undefined> {
  return (await workspace.blob(attachment.id)) ?? (await sync?.download(attachment.id, { cache }));
}

/** One attached file: its thumbnail or icon, name and size, download and delete. */
export function AttachmentItem({ attachment }: { attachment: Attachment }) {
  const workspace = useWorkspace();
  const sync = useSync();
  const { run } = useUi();
  const [busy, setBusy] = useState(false);
  const thumbnail = useThumbnail(attachment);
  const [preview, setPreview] = useState(false);
  const load = useCallback(() => bytes(attachment, workspace, sync), [attachment, workspace, sync]);
  const close = useCallback(() => setPreview(false), []);

  const save = () =>
    run(async () => {
      setBusy(true);
      try {
        const data = await bytes(attachment, workspace, sync, true);
        if (!data) throw new Error("This file is not on this device, and no account has it");
        // Always a download, never shown inline: the file is the user's, not the app's.
        download(new Uint8Array(data), attachment.name, "application/octet-stream");
      } finally {
        setBusy(false);
      }
    });

  return (
    <li className="flex items-center gap-3 border-b border-line py-2">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left hover:bg-hover"
        aria-label={`Open ${attachment.name}`}
        onClick={() => setPreview(true)}
      >
        <span className="attachment-thumb" aria-hidden>
          {thumbnail ? (
            <img src={thumbnail} alt="" className="size-full object-cover" />
          ) : (
            <LuFile size={18} />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">{attachment.name}</span>
          <span className="block text-xs text-faint">{formatSize(attachment.size)}</span>
        </span>
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={`Download ${attachment.name}`}
        onClick={save}
        disabled={busy}
      >
        <LuDownload aria-hidden size={16} />
      </button>
      <button
        type="button"
        className="icon-button hover:text-overdue"
        aria-label={`Delete ${attachment.name}`}
        onClick={() => run(() => workspace.deleteAttachment(attachment.id))}
      >
        <LuTrash2 aria-hidden size={16} />
      </button>
      {preview && <AttachmentPreview file={attachment} load={load} close={close} />}
    </li>
  );
}

/**
 * An object URL for an image attachment's thumbnail (never SVG), fetched from its account when
 * the bytes are not on this device; `undefined` for other files or while loading.
 */
function useThumbnail(attachment: Attachment): string | undefined {
  const workspace = useWorkspace();
  const sync = useSync();
  const [url, setUrl] = useState<string>();
  const previewable = isPreviewable(attachment.mimeType);

  useEffect(() => {
    if (!previewable) return;
    let created: string | undefined;
    let cancelled = false;
    bytes(attachment, workspace, sync)
      .then((data) => {
        if (cancelled || !data) return;
        created = URL.createObjectURL(new Blob([data], { type: attachment.mimeType }));
        setUrl(created);
      })
      .catch((error: unknown) => {
        log("warn", "web.attachments.thumbnail.failed", { error: message(error) });
      });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [attachment, previewable, workspace, sync]);

  return url;
}
