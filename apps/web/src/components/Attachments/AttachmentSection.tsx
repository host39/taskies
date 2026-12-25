import { type Attachment, isPreviewable, type Task } from "@taskies/wasm";
import { AttachmentPreview } from "@web/components/Attachments/AttachmentPreview";
import { readFiles, storage } from "@web/components/Attachments/files";
import { attachmentName } from "@web/components/Attachments/preview";
import { download, formatSize } from "@web/components/Backup/backup";
import { message, useUi } from "@web/components/Shell/ui";
import { log } from "@web/logging";
import type { Sync } from "@web/sync/engine";
import { useSync, useSyncState } from "@web/sync/hooks";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import type { Workspace } from "@web/workspace/workspace";
import { type ChangeEvent, useCallback, useEffect, useRef, useState } from "react";
import { LuDownload, LuFile, LuPaperclip, LuPlus, LuTrash2 } from "react-icons/lu";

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
  const files = attachments.filter((attachment) => attachment.taskId === task.id);
  const where = storage(task.projectId, projects, accounts);

  const picked = (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(event.target.files ?? [])];
    event.target.value = "";
    if (chosen.length) attach(chosen);
  };

  return (
    <section aria-label="Attachments">
      <div className="sheet-row">
        <span className="sheet-icon">
          <LuPaperclip aria-hidden size={18} />
        </span>
        <span className="sheet-label">Attachments</span>
        <span className="sheet-field text-muted">
          {files.length || (where === "device" ? "Stay on This Device" : "None")}
        </span>
        <button
          type="button"
          className="outline-button ml-3 h-7 px-2.5 text-xs"
          aria-label="Add Attachment"
          onClick={() => input.current?.click()}
        >
          <LuPlus aria-hidden size={13} />
          Add
        </button>
        <input ref={input} type="file" multiple hidden onChange={picked} />
      </div>
      {files.length > 0 && (
        <ul aria-label="Attached files">
          {files.map((attachment) => (
            <AttachmentItem key={attachment.id} attachment={attachment} />
          ))}
        </ul>
      )}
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
  const file =
    (await workspace.blob(attachment.id)) ?? (await sync?.download(attachment.id, { cache }));
  return file?.arrayBuffer();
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
  const name = attachmentName(attachment.name);

  const save = () =>
    run(async () => {
      setBusy(true);
      try {
        const data = await bytes(attachment, workspace, sync, true);
        if (!data) throw new Error("This file is not on this device, and no account has it");
        // Always a download, never shown inline: the file is the user's, not the app's.
        download(new Uint8Array(data), name, "application/octet-stream");
      } finally {
        setBusy(false);
      }
    });

  return (
    <li className="flex items-center gap-3 border-b border-line py-2">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left hover:bg-hover"
        aria-label={`Preview ${name}`}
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
          <span className="block truncate text-sm">{name}</span>
          <span className="block text-xs text-faint">{formatSize(attachment.size)}</span>
        </span>
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={`Download ${name}`}
        onClick={save}
        disabled={busy}
      >
        <LuDownload aria-hidden size={16} />
      </button>
      <button
        type="button"
        className="icon-button hover:text-overdue"
        aria-label={`Delete ${name}`}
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
