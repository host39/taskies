import { usePhone } from "@web/components/Shell/usePhone";
import { type ReactNode, type RefObject, type ToggleEvent, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

/** What the trigger button spreads: it opens and closes the popover natively. */
export type TriggerProps = {
  ref: RefObject<HTMLButtonElement | null>;
  popoverTarget: string;
  "aria-expanded": boolean;
  "aria-haspopup": "menu" | "dialog";
  "aria-controls": string;
};

type PopoverProps = {
  /** Draws the button that opens the popover. */
  trigger: (props: TriggerProps) => ReactNode;
  /** The popover's accessible name. */
  label: string;
  role?: "menu" | "dialog";
  /** Which edge of the trigger the popover lines up with. */
  align?: "start" | "end";
  className?: string;
  /** The content, mounted only while open; `close` hides the popover. */
  children: (close: () => void) => ReactNode;
};

const GAP = 4;
const MARGIN = 8;

/**
 * The panel's classes: next to its trigger on wide screens, with the caller's size; on a phone a
 * sheet across the bottom edge, as wide as the screen, like a dialog there.
 */
export function popoverClass(phone: boolean, className?: string): string {
  return phone ? "popover popover-sheet" : `popover ${className ?? ""}`.trim();
}

/**
 * A native popover (`popover="auto"`): it opens in the top layer, so no scrolling list or dialog
 * clips it, and the browser closes it on Escape or a click outside and returns focus to the
 * trigger. It opens below the trigger, or above when there is no room below. On a phone it rises
 * from the bottom edge as a sheet instead, with big rows (`.popover-sheet` in main.css).
 */
export function Popover({
  trigger,
  label,
  role = "dialog",
  align = "end",
  className,
  children,
}: PopoverProps) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const phone = usePhone();

  const place = () => {
    const anchor = button.current?.getBoundingClientRect();
    const element = panel.current;
    if (!anchor || !element) return;
    if (phone) {
      // The sheet's place comes from its class; drop any left from a wider window.
      element.style.top = "";
      element.style.left = "";
      element.style.right = "";
      return;
    }
    element.style.top = `${anchor.bottom + GAP}px`;
    if (align === "end") {
      element.style.left = "auto";
      element.style.right = `${Math.max(MARGIN, window.innerWidth - anchor.right)}px`;
    } else {
      element.style.right = "auto";
      element.style.left = `${Math.max(MARGIN, anchor.left)}px`;
    }
  };

  const fit = () => {
    const anchor = button.current?.getBoundingClientRect();
    const element = panel.current;
    if (!anchor || !element || phone) return;
    const box = element.getBoundingClientRect();
    if (box.bottom > window.innerHeight - MARGIN && anchor.top - GAP - box.height > MARGIN) {
      element.style.top = `${anchor.top - GAP - box.height}px`;
    }
    if (box.left < MARGIN) {
      element.style.right = "auto";
      element.style.left = `${MARGIN}px`;
    }
  };

  return (
    <>
      {trigger({
        ref: button,
        popoverTarget: id,
        "aria-expanded": open,
        "aria-haspopup": role === "menu" ? "menu" : "dialog",
        "aria-controls": id,
      })}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role is menu or dialog, both take a name */}
      <div
        ref={panel}
        id={id}
        popover="auto"
        role={role}
        aria-label={label}
        className={popoverClass(phone, className)}
        onBeforeToggle={(event: ToggleEvent<HTMLDivElement>) => {
          if (event.newState !== "open") return;
          place();
          // Render the content before the browser shows the popover, so it never opens empty.
          flushSync(() => setOpen(true));
        }}
        onToggle={(event: ToggleEvent<HTMLDivElement>) => {
          if (event.newState === "closed") {
            setOpen(false);
            return;
          }
          fit();
          panel.current
            ?.querySelector<HTMLElement>(
              "[data-autofocus], [role^=menuitem]:not(:disabled), input:not(:disabled), button:not(:disabled)"
            )
            ?.focus();
        }}
      >
        {open && children(() => panel.current?.hidePopover())}
      </div>
    </>
  );
}
