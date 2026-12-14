// Swipe a task row on a touch screen: right to complete, left to schedule. Only touch pointers
// swipe; the mouse, the keyboard and screen readers use the checkbox and the "Schedule" item of
// the row's menu instead. The row keeps `touch-action: pan-y`, so the browser still scrolls the
// list, and a long press still starts a drag (the drag sensor gives up once the finger moves).

import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from "react";

export type Swipe = "complete" | "schedule";

/** How far a finger moves before the row decides between a swipe and a scroll, in pixels. */
const SLOP = 10;

/** The longest swipe an action needs, in pixels; narrow rows need 35% of their width. */
const REACH = 120;

/** The distance a swipe must cover on a row this wide. */
export function reach(width: number): number {
  return Math.min(REACH, width * 0.35);
}

/** The action a swipe released at `offset` pixels triggers, if any. */
export function swipeAction(offset: number, width: number): Swipe | null {
  const needed = reach(width);
  if (offset >= needed) return "complete";
  if (offset <= -needed) return "schedule";
  return null;
}

/** Which way a finger is going once it has moved far enough, or `null` until then. */
function axis(dx: number, dy: number): "x" | "y" | null {
  if (Math.hypot(dx, dy) < SLOP) return null;
  return Math.abs(dx) > Math.abs(dy) ? "x" : "y";
}

type Track = { x: number; y: number; id: number; width: number; axis: "x" | "y" | null };

/**
 * The swipe of one row: the current offset (0 at rest), whether the finger is down, and the
 * handlers for the element that moves. `enabled` turns it off, for example while the row drags.
 */
export function useSwipe(onSwipe: (action: Swipe) => void, enabled: boolean) {
  const [offset, setOffset] = useState(0);
  const [width, setWidth] = useState(0);
  const [moving, setMoving] = useState(false);
  const track = useRef<Track | null>(null);
  const swiped = useRef(false);

  useEffect(() => {
    if (enabled) return;
    track.current = null;
    setMoving(false);
    setOffset(0);
  }, [enabled]);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    swiped.current = false;
    if (!enabled || event.pointerType !== "touch" || !event.isPrimary) return;
    track.current = {
      x: event.clientX,
      y: event.clientY,
      id: event.pointerId,
      width: event.currentTarget.offsetWidth,
      axis: null,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const current = track.current;
    if (!current || event.pointerId !== current.id) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (current.axis === null) {
      current.axis = axis(dx, dy);
      if (current.axis === "x") {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setWidth(current.width);
        setMoving(true);
      }
    }
    if (current.axis !== "x") return;
    swiped.current = true;
    setOffset(dx);
  };

  const finish = (event: PointerEvent<HTMLElement>) => {
    const current = track.current;
    if (!current || event.pointerId !== current.id) return;
    track.current = null;
    if (current.axis !== "x") return;
    setMoving(false);
    setOffset(0);
    const action =
      event.type === "pointerup" ? swipeAction(event.clientX - current.x, current.width) : null;
    if (action) onSwipe(action);
  };

  /** A swipe ends with a click on the row's title; it must not open the task. */
  const onClickCapture = (event: MouseEvent<HTMLElement>) => {
    if (!swiped.current) return;
    swiped.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return {
    offset,
    width,
    moving,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish,
      onClickCapture,
    },
  };
}
