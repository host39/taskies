import type { Attachment } from "@taskies/wasm";
import { invoke } from "@tauri-apps/api/core";
import { AttachmentOptions } from "@web/components/Attachments/AttachmentOptions";
import { ImagePreview } from "@web/components/Attachments/ImagePreview";
import {
  type AttachmentAction,
  attachmentAction,
  attachmentName,
  type Preview,
} from "@web/components/Attachments/preview";
import { download } from "@web/components/Backup/backup";
import { Dialog } from "@web/components/Dialog/Dialog";
import { message } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { isAndroid, isNative } from "@web/native";
import { useCallback, useEffect, useRef, useState } from "react";
import { LuX } from "react-icons/lu";

function canPlay(kind: "audio" | "video", type: string) {
  return document.createElement(kind).canPlayType(type) !== "";
}

export function AttachmentPreview({
  file,
  load,
  close,
}: {
  file: Attachment;
  load: () => Promise<ArrayBuffer | undefined>;
  close: () => void;
}) {
  const native = isNative() && (isAndroid() || /Linux/.test(navigator.userAgent));
  const [content, setContent] = useState<{
    kind: AttachmentAction;
    bytes: ArrayBuffer;
    url?: string;
  }>();
  const [error, setError] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const handingOff = useRef(false);

  const open = async () => {
    if (!content || handingOff.current) return;
    handingOff.current = true;
    setOpening(true);
    setError(undefined);
    try {
      await invoke("open_attachment", content.bytes, {
        headers: {
          "x-attachment-name": encodeURIComponent(file.name),
          "x-attachment-type": file.mimeType,
        },
      });
      close();
    } catch (failure) {
      setError(message(failure));
    } finally {
      handingOff.current = false;
      setOpening(false);
    }
  };

  const name = attachmentName(file.name);
  const save = () => {
    if (!content) return;
    try {
      download(new Uint8Array(content.bytes), name, "application/octet-stream");
      close();
    } catch (failure) {
      setError(message(failure));
    }
  };

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    setContent(undefined);
    setError(undefined);
    setPreviewFailed(false);
    load()
      .then((bytes) => {
        if (!active) return;
        if (!bytes) throw new Error("This file is not on this device, and no account has it");
        const kind = attachmentAction(file.mimeType, canPlay);
        if (kind === "image" || kind === "audio" || kind === "video") {
          url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
        }
        setContent({ kind, bytes, url });
      })
      .catch((failure: unknown) => {
        if (active) setError(message(failure));
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file.mimeType, load]);

  const failed = useCallback(() => setPreviewFailed(true), []);

  return (
    <Dialog
      open
      onClose={close}
      label={`Preview ${name}`}
      className="w-[min(60rem,calc(100%-1rem))] max-w-none overflow-hidden"
    >
      <header className="flex items-center justify-between gap-2 border-b border-line px-3 py-1">
        <h3 className="truncate text-sm font-semibold">{name}</h3>
        <button
          type="button"
          className="icon-button"
          aria-label="Close Preview"
          onClick={close}
          data-autofocus
        >
          <LuX aria-hidden size={18} />
        </button>
      </header>
      {content ? (
        content.kind === "save" || previewFailed ? (
          <AttachmentOptions
            name={file.name}
            type={file.mimeType}
            native={native}
            failed={previewFailed}
            error={error}
            opening={opening}
            onOpen={open}
            onSave={save}
          />
        ) : (
          <PreviewContent
            content={{ ...content, kind: content.kind }}
            name={name}
            onError={failed}
          />
        )
      ) : error ? (
        <StatusNotice tone="error" title="Couldn’t Load File" className="m-4">
          {error}
        </StatusNotice>
      ) : (
        <StatusNotice tone="loading" title="Loading File…" className="m-4" />
      )}
    </Dialog>
  );
}

function PreviewContent({
  content,
  name,
  onError,
}: {
  content: { kind: Preview; bytes: ArrayBuffer; url?: string };
  name: string;
  onError: () => void;
}) {
  switch (content.kind) {
    case "image":
      return content.url && <ImagePreview url={content.url} name={name} onError={onError} />;
    case "pdf":
      return <LazyPdf bytes={content.bytes} onError={onError} />;
    case "text":
      return (
        <textarea
          aria-label="Attachment Text"
          readOnly
          className="block h-[68dvh] w-full resize-none bg-canvas p-4 font-mono text-sm text-fg"
          value={new TextDecoder().decode(content.bytes)}
        />
      );
    case "audio":
      return (
        // biome-ignore lint/a11y/useMediaCaption: the attached recording is supplied without captions
        <audio
          aria-label={name}
          className="mx-auto my-4 w-full max-w-lg"
          src={content.url}
          controls
          onError={onError}
        />
      );
    case "video":
      return (
        // biome-ignore lint/a11y/useMediaCaption: the attached recording is supplied without captions
        <video
          aria-label={name}
          className="mx-auto max-h-[68dvh] w-full"
          src={content.url}
          controls
          playsInline
          onError={onError}
        />
      );
  }
}

function LazyPdf({ bytes, onError }: { bytes: ArrayBuffer; onError: () => void }) {
  const [Viewer, setViewer] =
    useState<typeof import("@web/components/Attachments/PdfPreview").default>();
  useEffect(() => {
    let active = true;
    import("@web/components/Attachments/PdfPreview")
      .then(({ default: Preview }) => {
        if (active) setViewer(() => Preview);
      })
      .catch(() => {
        if (active) onError();
      });
    return () => {
      active = false;
    };
  }, [onError]);
  return Viewer ? (
    <Viewer bytes={bytes} onError={onError} />
  ) : (
    <StatusNotice tone="loading" title="Loading PDF…" className="m-4" />
  );
}
