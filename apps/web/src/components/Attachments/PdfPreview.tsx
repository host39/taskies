import { StatusNotice } from "@web/components/Status/StatusNotice";
import { getDocument, type PDFDocumentProxy, PDFWorker } from "pdfjs-dist/legacy/build/pdf.mjs";
import { useEffect, useRef, useState } from "react";

export default function PdfPreview({
  bytes,
  onError,
}: {
  bytes: ArrayBuffer;
  onError: () => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    const dispose = () => {
      worker?.destroy();
      port?.terminate();
    };
    let loading: ReturnType<typeof getDocument>;
    try {
      port = new Worker(new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url), {
        type: "module",
      });
      worker = PDFWorker.create({ port });
      loading = getDocument({
        data: new Uint8Array(bytes.slice(0)),
        worker,
        enableXfa: false,
        useWasm: false,
        maxImageSize: 16_777_216,
        useSystemFonts: true,
      });
    } catch {
      dispose();
      onError();
      return;
    }
    let active = true;
    const fail = () => {
      if (active) onError();
    };
    port.addEventListener("error", fail);
    loading.promise
      .then((doc) => {
        if (!active) return;
        if (doc.numPages > 500) onError();
        else setPdf(doc);
      })
      .catch(fail);
    return () => {
      active = false;
      void loading
        .destroy()
        .finally(dispose)
        .catch(() => undefined);
    };
  }, [bytes, onError]);

  if (!pdf) return <StatusNotice tone="loading" title="Loading PDF…" className="m-4" />;
  return (
    <>
      <div className="flex items-center justify-center gap-2 p-2">
        <button
          type="button"
          className="secondary-button"
          aria-label="Zoom Out"
          disabled={zoom <= 0.75}
          onClick={() => setZoom(zoom - 0.25)}
        >
          −
        </button>
        <span className="text-sm">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="secondary-button"
          aria-label="Zoom In"
          disabled={zoom >= 2.5}
          onClick={() => setZoom(zoom + 0.25)}
        >
          +
        </button>
      </div>
      <div className="h-[65dvh] overflow-auto bg-canvas p-3">
        {Array.from({ length: pdf.numPages }, (_, i) => i + 1).map((page) => (
          <PdfPage key={page} pdf={pdf} number={page} zoom={zoom} onError={onError} />
        ))}
      </div>
    </>
  );
}

function PdfPage({
  pdf,
  number,
  zoom,
  onError,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  zoom: number;
  onError: () => void;
}) {
  const frame = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [ratio, setRatio] = useState(0.77);
  useEffect(() => {
    if (!frame.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
      rootMargin: "300px",
    });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = canvas.current;
    const container = frame.current;
    if (!visible || !element || !container) return;
    let cancelled = false;
    let render: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    pdf
      .getPage(number)
      .then((page) => {
        if (cancelled) return;
        const original = page.getViewport({ scale: 1 });
        setRatio(original.width / original.height);
        const scale = Math.min(
          container.clientWidth / original.width,
          2200 / Math.max(original.width, original.height)
        );
        const viewport = page.getViewport({ scale });
        element.width = Math.ceil(viewport.width);
        element.height = Math.ceil(viewport.height);
        render = page.render({ canvas: element, viewport });
        return render.promise;
      })
      .catch(() => {
        if (!cancelled) onError();
      });
    return () => {
      cancelled = true;
      render?.cancel();
    };
  }, [pdf, number, visible, onError]);

  return (
    <figure
      ref={frame}
      aria-label={`Page ${number}`}
      className="mx-auto mb-3 bg-white"
      style={{ width: `${zoom * 100}%`, aspectRatio: ratio }}
    >
      {visible && <canvas ref={canvas} className="block w-full" aria-label={`Page ${number}`} />}
    </figure>
  );
}
