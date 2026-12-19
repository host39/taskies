import { type PointerEvent, useCallback, useEffect, useRef, useState } from "react";

type Point = { x: number; y: number };

function distance(points: Map<number, Point>) {
  const [a, b] = points.values();
  return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
}

export function ImagePreview({
  url,
  name,
  onError,
}: {
  url: string;
  name: string;
  onError: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const magnify = useCallback(
    (factor: number) => setZoom((value) => Math.min(5, Math.max(1, value * factor))),
    []
  );

  const resize = useCallback(() => {
    const frame = viewport.current;
    const bitmap = image.current;
    if (!frame || !bitmap?.naturalWidth) return;
    setFit(
      Math.min(
        frame.clientWidth,
        bitmap.naturalWidth,
        (frame.clientHeight * bitmap.naturalWidth) / bitmap.naturalHeight
      )
    );
  }, []);

  useEffect(() => {
    const frame = viewport.current;
    if (!frame) return;
    const observer = new ResizeObserver(resize);
    observer.observe(frame);
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      magnify(event.deltaY > 0 ? 0.9 : 1.1);
    };
    frame.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer.disconnect();
      frame.removeEventListener("wheel", wheel);
    };
  }, [magnify, resize]);

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const positions = pointers.current;
    const previous = positions.get(event.pointerId);
    if (!previous) return;
    const before = distance(positions);
    positions.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = distance(positions);
    if (before && after) magnify(after / before);
    else if (zoom > 1) {
      event.currentTarget.scrollLeft += previous.x - event.clientX;
      event.currentTarget.scrollTop += previous.y - event.clientY;
    }
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
  };

  return (
    <>
      <div className="flex items-center justify-center gap-2 p-2">
        <button
          type="button"
          className="secondary-button"
          aria-label="Zoom Out"
          disabled={zoom <= 1}
          onClick={() => magnify(0.8)}
        >
          −
        </button>
        <button
          type="button"
          className="secondary-button"
          aria-label="Fit Image"
          onClick={() => setZoom(1)}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          className="secondary-button"
          aria-label="Zoom In"
          disabled={zoom >= 5}
          onClick={() => magnify(1.25)}
        >
          +
        </button>
      </div>
      <div
        ref={viewport}
        className="h-[65dvh] touch-none overflow-auto bg-canvas"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onLostPointerCapture={end}
      >
        <img
          ref={image}
          src={url}
          alt={name}
          draggable={false}
          onLoad={resize}
          onError={onError}
          className="mx-auto block max-w-none select-none"
          style={{ width: fit * zoom }}
        />
      </div>
    </>
  );
}
